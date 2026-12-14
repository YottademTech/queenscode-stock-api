import { expect, test } from 'vitest';
import { AppError } from '../src/errors.ts';
import { PHOTO, SHELF_SECRET, adjustment, countRow, noDetails, saveCounts, testServer } from './harness.ts';

const view = (n: number) => ({ ...PHOTO, data: Buffer.from(`view ${n}`).toString('base64') });

test('the admin page counts the images computer vision read today', async () => {
  const server = await testServer();
  await server.post('registerShelfCounter', { url: 'https://quiet-river-example.trycloudflare.com', counterSecret: SHELF_SECRET });
  expect((await server.post('dashboard')).data.vision).toEqual({ imagesToday: 0 });

  // A hover count: three views looked at, then one view and two close-ups read.
  server.shelf.reading = { lookFor: 'black pump bottle' };
  await server.post('hoverLook', { images: [view(2), view(3), view(1)] });
  expect((await server.post('dashboard')).data.vision).toEqual({ imagesToday: 3 });
  server.shelf.reading = { photoNote: '', items: [{ ...noDetails, otherDetails: [], productCode: 'RG-BLK-500', fullCartons: 0, packSize: 0, loosePieces: 3, confidence: 'High', note: '' }] };
  await server.post('analyzeHover', { location: 'Shop shelf', images: [view(3), PHOTO, PHOTO], countViews: 1, counted: { phrase: 'black pump bottle', counts: [2, 3, 1], checked: 3 } });
  // One photo counted with outlines from a row.
  await server.post('shelfCount', { image: view(4), phrase: 'jar' });
  // A hover count with no look before it: its two views are counted here, and read with the close-up.
  server.shelf.reading = { photoNote: '', items: [] };
  await server.post('analyzeHover', { location: 'Shop shelf', images: [view(1), view(2), PHOTO], countViews: 2 });

  expect((await server.post('dashboard')).data.vision).toEqual({ imagesToday: 3 + 3 + 1 + 4 });

  // Yesterday's figure is not today's.
  await server.db.execute("update vision_usage set day = day - 1");
  expect((await server.post('dashboard')).data.vision).toEqual({ imagesToday: 0 });
});

test('the calendar lists everything entered on one day, by the shop\'s clock', async () => {
  const server = await testServer();
  await server.post('saveCounts', saveCounts([countRow({ productCode: 'RG-BLK-500', loosePieces: 4 })], { counter: 'Kofi' }));
  await server.post('adjust', adjustment({ productCode: 'RG-YEL', type: 'add', quantity: 2, counter: 'Ama', reason: 'Found behind the shelf' }));
  // An entry from three days ago, as the stand-in Sheet's own count is made to be.
  await server.db.execute("update photo_counts set created_at = now() - interval '3 days' where counter <> 'Kofi'");

  const today = (await server.post('dashboard')).data.today;
  const reply = await server.post('entriesOn', { day: today });
  expect(reply.data.day).toBe(today);
  expect(reply.data.entries.map((entry: { kind: string; code: string; counter: string; pieces: number }) => [entry.kind, entry.code, entry.counter, entry.pieces])).toEqual([
    ['add', 'RG-YEL', 'Ama', 2],
    ['count', 'RG-BLK-500', 'Kofi', 4],
  ]);
  expect(reply.data.entries[0]).toMatchObject({ location: 'Shop shelf', note: 'Found behind the shelf', name: expect.any(String) });

  const earlier = new Date(Date.parse(`${today}T12:00:00Z`) - 3 * 86_400_000).toISOString().slice(0, 10);
  expect((await server.post('entriesOn', { day: earlier })).data.entries.map((entry: { code: string }) => entry.code)).toEqual(['RG-YEL']);
  expect((await server.post('entriesOn', { day: '2020-01-01' })).data.entries).toEqual([]);
  for (const day of ['', 'yesterday', '2026-13-40', 20261129, undefined]) {
    expect((await server.post('entriesOn', { day })).error?.code, String(day)).toBe('invalid_request');
  }
});

test('a product photo is read by Claude until the admin switches to the Mac', async () => {
  const label = { ...noDetails, otherDetails: [{ label: 'Skin type', value: 'Dry' }], name: 'Amara Shea Lotion', size: '400 ml', barcode: '6034000281958', expiry: '2028-08', note: 'Clear label.' };

  // Nothing switched: Claude reads it, and it counts against the day's Claude photos.
  const plain = await testServer();
  plain.vision.answer = label;
  expect((await plain.post('readProductLabel', { image: PHOTO })).data).toMatchObject({ name: 'Amara Shea Lotion', barcode: '6034000281958', otherDetails: 'Skin type: Dry' });
  expect(plain.vision.questions).toHaveLength(1);
  expect(plain.shelf.read).toEqual([]);
  expect((await plain.post('dashboard')).data).toMatchObject({ claude: { usedToday: 1 }, vision: { imagesToday: 0 } });

  // Switched to the Mac: its reader is asked the same question, and Claude is not asked at all.
  const server = await testServer();
  await server.post('registerShelfCounter', { url: 'https://quiet-river-example.trycloudflare.com', counterSecret: SHELF_SECRET });
  await server.post('setPhotoReader', { reader: 'local' });
  server.shelf.reading = label;
  const reply = await server.post('readProductLabel', { image: PHOTO });
  expect(reply.data).toMatchObject({ name: 'Amara Shea Lotion', size: '400 ml', barcode: '6034000281958', expiry: '2028-08', otherDetails: 'Skin type: Dry', note: 'Clear label.' });
  expect(server.shelf.read).toHaveLength(1);
  expect(server.shelf.read[0]?.question).toMatchObject({ images: [PHOTO], views: 1, question: 'Read this product photo.' });
  expect(server.shelf.read[0]?.question.instructions).toBe(plain.vision.questions[0]?.instructions);
  expect(server.vision.questions).toEqual([]);
  expect((await server.post('dashboard')).data).toMatchObject({ claude: { usedToday: 0 }, vision: { imagesToday: 1 } });

  // The Mac off: the read fails in plain words, and Claude is still not asked.
  server.shelf.failure = new AppError('counter_unavailable', 'The shelf counter on the Mac did not answer.');
  expect((await server.post('readProductLabel', { image: PHOTO })).error).toEqual({ code: 'counter_unavailable', message: 'The shelf counter on the Mac did not answer.' });
  expect(server.vision.questions).toEqual([]);
});
