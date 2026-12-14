import { expect, test } from 'vitest';
import { AppError } from '../src/errors.ts';
import { PHOTO, SHELF_SECRET, noDetails, testServer } from './harness.ts';

const MAC = 'https://quiet-river-example.trycloudflare.com';
const label = { ...noDetails, otherDetails: [], name: 'Amara Shea Lotion', note: 'Clear label.' };
const counted = { photoNote: '', items: [{ ...noDetails, otherDetails: [], productCode: 'RG-YEL', fullCartons: 1, packSize: 12, loosePieces: 3, confidence: 'High', note: '' }] };
const macOff = () => new AppError('counter_unavailable', 'The shelf counter on the Mac did not answer.');

test('the admin switches the reader with the app\'s secret alone, and the choice is checked', async () => {
  // No shelf counter key on the server, and none sent: the switch still works.
  const server = await testServer({ shelfSecret: '' });
  // Until the admin switches, Claude reads.
  expect((await server.post('bootstrap')).data.photoReader).toEqual({ reader: 'claude', claudeFallback: false });

  for (const reader of ['', 'gpt', 'auto', null, 1]) {
    expect((await server.post('setPhotoReader', { reader })).error?.code, String(reader)).toBe('invalid_request');
  }
  expect((await server.post('setPhotoReader', { reader: 'local', claudeFallback: 'yes' })).error?.code).toBe('invalid_request');

  expect((await server.post('setPhotoReader', { reader: 'local', claudeFallback: true })).data).toEqual({ reader: 'local', claudeFallback: true });
  expect((await server.post('bootstrap')).data.photoReader).toEqual({ reader: 'local', claudeFallback: true });
  // Switching again replaces the choice. A key sent by an older desktop app is ignored.
  await server.post('setPhotoReader', { reader: 'claude', counterSecret: 'anything' });
  expect((await server.post('bootstrap')).data.photoReader).toEqual({ reader: 'claude', claudeFallback: false });
  expect((await server.post('bootstrap')).data.actions).toContain('setPhotoReader');

  // Without the app's secret nothing is switched.
  expect((await server.post('setPhotoReader', { reader: 'local', secret: 'wrong' })).error?.code).toBe('unauthorized');
  expect((await server.post('bootstrap')).data.photoReader).toEqual({ reader: 'claude', claudeFallback: false });
});

test('with Claude chosen, labels and counts go to Claude even where the shop has a Mac', async () => {
  const server = await testServer();
  await server.post('registerShelfCounter', { url: MAC, counterSecret: SHELF_SECRET });
  await server.post('setPhotoReader', { reader: 'claude' });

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
  await server.post('setPhotoReader', { reader: 'local' });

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
  await server.post('setPhotoReader', { reader: 'local', claudeFallback: true });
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

test('Details only follows the switch: Claude by default, the Mac when chosen, and Claude again when the Mac is off with the fallback on', async () => {
  const server = await testServer();
  await server.post('registerShelfCounter', { url: MAC, counterSecret: SHELF_SECRET });
  const closeUps = { location: 'Shop shelf', images: [PHOTO, PHOTO] };

  // Nothing switched: Claude reads the close-ups, counted against the daily limit, and the Mac is left alone.
  server.vision.answer = counted;
  expect((await server.post('analyzeDetails', closeUps)).data.items[0]).toMatchObject({ productCode: 'RG-YEL', fullCartons: 0, packSize: null, loosePieces: 0 });
  expect(server.vision.questions).toHaveLength(1);
  expect(server.vision.questions[0]).toMatchObject({ views: 0, effort: 'high' });
  expect(server.vision.questions[0]?.question).toContain('Nothing is to be counted here');
  expect(server.shelf.read).toEqual([]);

  // The Mac chosen: it reads, and Claude is not asked.
  await server.post('setPhotoReader', { reader: 'local' });
  server.shelf.reading = counted;
  expect((await server.post('analyzeDetails', closeUps)).data.items[0]).toMatchObject({ productCode: 'RG-YEL', loosePieces: 0 });
  expect(server.shelf.read).toHaveLength(1);
  expect(server.vision.questions).toHaveLength(1);

  // The Mac chosen and off: it fails in plain words, unless the fallback is on.
  server.shelf.failure = macOff();
  expect((await server.post('analyzeDetails', closeUps)).error?.code).toBe('counter_unavailable');
  await server.post('setPhotoReader', { reader: 'local', claudeFallback: true });
  expect((await server.post('analyzeDetails', closeUps)).ok).toBe(true);
  expect(server.vision.questions).toHaveLength(2);
  expect((await server.post('dashboard')).data).toMatchObject({ claude: { usedToday: 2 }, vision: { imagesToday: 2 } });
});
