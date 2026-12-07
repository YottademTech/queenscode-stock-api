import { expect, test } from 'vitest';
import { AppError } from '../src/errors.ts';
import { PHOTO, SECRET, SHELF_SECRET, noDetails, testServer } from './harness.ts';

const MAC = 'https://quiet-river-example.trycloudflare.com';
const label = { ...noDetails, otherDetails: [], name: 'Amara Shea Lotion', note: 'Clear label.' };
const counted = { photoNote: '', items: [{ ...noDetails, otherDetails: [], productCode: 'RG-YEL', fullCartons: 1, packSize: 12, loosePieces: 3, confidence: 'High', note: '' }] };
const macOff = () => new AppError('counter_unavailable', 'The shelf counter on the Mac did not answer.');

test('only the owner\'s desktop, holding the shelf counter key, can choose the reader', async () => {
  const server = await testServer();
  expect((await server.post('bootstrap')).data.photoReader).toEqual({ reader: 'auto', claudeFallback: false });

  // The app's secret alone, which every phone holds, is not enough.
  expect((await server.post('setPhotoReader', { reader: 'claude' })).error?.code).toBe('unauthorized');
  expect((await server.post('setPhotoReader', { reader: 'claude', counterSecret: SECRET })).error?.code).toBe('unauthorized');
  for (const reader of ['', 'gpt', null, 1]) {
    expect((await server.post('setPhotoReader', { reader, counterSecret: SHELF_SECRET })).error?.code, String(reader)).toBe('invalid_request');
  }
  expect((await server.post('setPhotoReader', { reader: 'local', claudeFallback: 'yes', counterSecret: SHELF_SECRET })).error?.code).toBe('invalid_request');

  expect((await server.post('setPhotoReader', { reader: 'local', claudeFallback: true, counterSecret: SHELF_SECRET })).data)
    .toEqual({ reader: 'local', claudeFallback: true });
  expect((await server.post('bootstrap')).data.photoReader).toEqual({ reader: 'local', claudeFallback: true });
  // Choosing again replaces the choice.
  await server.post('setPhotoReader', { reader: 'claude', counterSecret: SHELF_SECRET });
  expect((await server.post('bootstrap')).data.photoReader).toEqual({ reader: 'claude', claudeFallback: false });
  expect((await server.post('bootstrap')).data.actions).toContain('setPhotoReader');
});

test('a server with no shelf counter key takes no choice', async () => {
  const server = await testServer({ shelfSecret: '' });
  expect((await server.post('setPhotoReader', { reader: 'claude', counterSecret: '' })).error?.code).toBe('not_configured');
});

test('with Claude chosen, labels and counts go to Claude even where the shop has a Mac', async () => {
  const server = await testServer();
  await server.post('registerShelfCounter', { url: MAC, counterSecret: SHELF_SECRET });
  await server.post('setPhotoReader', { reader: 'claude', counterSecret: SHELF_SECRET });

  server.vision.answer = label;
  expect((await server.post('readProductLabel', { image: PHOTO })).data).toMatchObject({ name: 'Amara Shea Lotion' });
  server.vision.answer = counted;
  expect((await server.post('analyzeCount', { location: 'Shop shelf', image: PHOTO })).data.items[0]).toMatchObject({ productCode: 'RG-YEL', loosePieces: 3 });

  expect(server.vision.questions).toHaveLength(2);
  expect(server.shelf.read).toEqual([]);
  expect((await server.post('dashboard')).data).toMatchObject({ claude: { usedToday: 2 }, vision: { imagesToday: 0 } });
});

test('with the Mac chosen, labels and counts are read there and Claude is not asked', async () => {
  const server = await testServer();
  await server.post('registerShelfCounter', { url: MAC, counterSecret: SHELF_SECRET });
  await server.post('setPhotoReader', { reader: 'local', counterSecret: SHELF_SECRET });

  server.shelf.reading = label;
  expect((await server.post('readProductLabel', { image: PHOTO })).data).toMatchObject({ name: 'Amara Shea Lotion', note: 'Clear label.' });
  server.shelf.reading = counted;
  const count = await server.post('analyzeCount', { location: 'Shop shelf', images: [PHOTO, PHOTO], countViews: 1 });
  expect(count.data.items[0]).toMatchObject({ productCode: 'RG-YEL', fullCartons: 1, loosePieces: 3 });
  expect(count.data.readingId).toBeUndefined();

  expect(server.shelf.read.map((read) => read.url)).toEqual([MAC, MAC]);
  expect(server.shelf.read[1]?.question).toMatchObject({ views: 1, effort: 'high' });
  expect(server.shelf.read[1]?.question.question).toMatch(/^Location: Shop shelf\n\nProduct list:\n/);
  // The Mac is never asked for SAM 3's words: that is only for the side-by-side test on Claude's reads.
  expect(Object.keys((server.shelf.read[1]?.question.schema as { properties: { items: { items: { properties: object } } } }).properties.items.items.properties)).not.toContain('lookFor');
  expect(server.vision.questions).toEqual([]);
  expect((await server.post('dashboard')).data).toMatchObject({ claude: { usedToday: 0 }, vision: { imagesToday: 3 } });

  // The Mac off, with no fallback: the read fails in plain words.
  server.shelf.failure = macOff();
  expect((await server.post('readProductLabel', { image: PHOTO })).error).toEqual({ code: 'counter_unavailable', message: 'The shelf counter on the Mac did not answer.' });
  expect((await server.post('analyzeCount', { location: 'Shop shelf', image: PHOTO })).error?.code).toBe('counter_unavailable');
  expect(server.vision.questions).toEqual([]);
});

test('with the Mac chosen and the fallback on, Claude reads only when the Mac cannot', async () => {
  const server = await testServer();
  await server.post('setPhotoReader', { reader: 'local', claudeFallback: true, counterSecret: SHELF_SECRET });
  server.vision.answer = label;

  // No Mac has ever set up: Claude reads.
  expect((await server.post('readProductLabel', { image: PHOTO })).data).toMatchObject({ name: 'Amara Shea Lotion' });
  expect(server.vision.questions).toHaveLength(1);

  // The Mac set up but off: Claude reads.
  await server.post('registerShelfCounter', { url: MAC, counterSecret: SHELF_SECRET });
  server.shelf.failure = macOff();
  expect((await server.post('readProductLabel', { image: PHOTO })).ok).toBe(true);
  expect(server.vision.questions).toHaveLength(2);

  // A photo the Mac refuses is the photo's problem: it is not sent to Claude.
  server.shelf.failure = new AppError('invalid_request', 'The photo could not be opened.');
  expect((await server.post('readProductLabel', { image: PHOTO })).error?.code).toBe('invalid_request');
  expect(server.vision.questions).toHaveLength(2);

  // The Mac answering: Claude is not asked.
  server.shelf.failure = null;
  server.shelf.reading = label;
  expect((await server.post('readProductLabel', { image: PHOTO })).ok).toBe(true);
  expect(server.vision.questions).toHaveLength(2);
});
