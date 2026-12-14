import { afterEach, expect, test, vi } from 'vitest';
import { AppError } from '../src/errors.ts';
import { withOutlines } from '../src/vision/hover.ts';
import { httpShelfClient } from '../src/vision/shelf.ts';
import { PHOTO, SHELF_SECRET, noDetails, testServer } from './harness.ts';

const ADDRESS = 'https://quiet-river-example.trycloudflare.com';
const view = (n: number) => ({ ...PHOTO, data: Buffer.from(`view ${n}`).toString('base64') });
const detail = (n: number) => ({ ...PHOTO, data: Buffer.from(`detail ${n}`).toString('base64') });
const read = (overrides: Record<string, unknown> = {}) => ({
  ...noDetails, otherDetails: [], productCode: 'RG-BLK-500', fullCartons: 0, packSize: 0, loosePieces: 9, confidence: 'Medium', note: 'Back row partly hidden.',
  lookFor: 'black pump bottle', barcode: '6034000281958', expiry: '2028-08', ...overrides,
});
/** A stand-in for SAM 3 that finds a given number of pieces in each view, by the view's picture. */
const finds = (byView: Record<string, number>) => (question: { image: string }) => ({
  items: Array.from({ length: byView[Buffer.from(question.image, 'base64').toString()] ?? 0 }, () => ({ box: [0, 0, 5, 5] as [number, number, number, number], score: 0.9 })),
  threshold: 0.7,
});

async function hoverServer() {
  const server = await testServer();
  await server.post('registerShelfCounter', { url: ADDRESS, counterSecret: SHELF_SECRET });
  return server;
}

afterEach(() => vi.unstubAllGlobals());

test('the Mac reads the close-ups and counts every view by outlines, and Claude is never asked', async () => {
  const server = await hoverServer();
  server.shelf.reading = { photoNote: 'One product.', items: [read()] };
  server.shelf.countFor = finds({ 'view 1': 12, 'view 2': 14, 'view 3': 14 });
  const details = [1, 2, 3, 4, 5, 6].map(detail);

  const reply = await server.post('analyzeHover', { location: 'Shop shelf', images: [view(1), view(2), view(3), ...details], countViews: 3 });
  expect(reply.ok).toBe(true);
  expect(reply.data.photoNote).toBe('One product.');
  expect(reply.data.items).toHaveLength(1);
  // The count is SAM 3's fullest view; two views agreeing on it make it High. The details are the reader's.
  expect(reply.data.items[0]).toMatchObject({
    productCode: 'RG-BLK-500', loosePieces: 14, fullCartons: 0, confidence: 'High', barcode: '6034000281958', expiry: '2028-08',
    note: 'Outlines counted 14 "black pump bottle", the most in one of 3 views (12, 14, 14). Back row partly hidden.',
    outlines: { phrase: 'black pump bottle', view: 1 },
  });
  expect(reply.data.items[0]).not.toHaveProperty('lookFor');

  // The reader was shown one view and all six close-ups, with the shop's product list, and asked for the words.
  expect(server.shelf.read).toHaveLength(1);
  const [{ url, question }] = server.shelf.read as [typeof server.shelf.read[number]];
  expect(url).toBe(ADDRESS);
  expect(question.images).toEqual([view(1), ...details]);
  expect(question.views).toBe(1);
  expect(question.question).toContain('RG-BLK-500');
  expect(question.question).toContain('lookFor: Two to four plain words');
  expect(question.schema).toMatchObject({ properties: { items: { items: { required: expect.arrayContaining(['lookFor']) } } } });
  // SAM 3 was asked about each view, by the reader's words.
  expect(server.shelf.asked.map((asked) => asked.question)).toEqual([1, 2, 3].map((n) => ({ image: view(n).data, phrase: 'black pump bottle', example: null })));

  expect(server.vision.questions).toEqual([]);
  expect(await server.db.execute('select * from claude_usage')).toHaveLength(0);
});

test('a hover count takes one to eight views and up to six close-ups', async () => {
  const server = await hoverServer();
  server.shelf.reading = { photoNote: '', items: [read()] };
  server.shelf.countFor = finds({ 'view 1': 5 });

  // The video alone: counted, with nothing to read details from but the one view.
  const alone = await server.post('analyzeHover', { location: 'Shop shelf', images: [view(1)], countViews: 1 });
  expect(alone.data.items[0]).toMatchObject({ loosePieces: 5, confidence: 'Medium', note: expect.stringContaining('in the one view') });

  const tooMany = await server.post('analyzeHover', { location: 'Shop shelf', images: [view(1), ...[1, 2, 3, 4, 5, 6, 7].map(detail)], countViews: 1 });
  expect(tooMany.error).toMatchObject({ code: 'invalid_request', message: expect.stringContaining('up to 6') });
  expect((await server.post('analyzeHover', { location: 'Nowhere', images: [view(1)], countViews: 1 })).error?.code).toBe('invalid_request');
  // A count read by Claude still takes three close-ups at most.
  expect((await server.post('analyzeCount', { location: 'Shop shelf', images: [view(1), ...[1, 2, 3, 4].map(detail)], countViews: 1 })).error?.message).toContain('up to 3');
});

test('says so when the outlines cannot be trusted', () => {
  const item = { ...noDetails, productCode: 'RG-BLK-500', fullCartons: 0, packSize: null, loosePieces: 9, confidence: 'High' as const, note: '' };

  // Views that disagree: close is Medium, far apart is Low.
  expect(withOutlines(item, 'jar', [20, 19, 12])).toMatchObject({ loosePieces: 20, confidence: 'Medium' });
  expect(withOutlines(item, 'jar', [20, 14, 12])).toMatchObject({ loosePieces: 20, confidence: 'Low' });
  expect(withOutlines(item, 'jar', [3, 2])).toMatchObject({ loosePieces: 3, confidence: 'Medium' });

  // Nothing found by those words: the reader's own count stays, marked for a check.
  expect(withOutlines(item, 'jar', [0, 0])).toMatchObject({
    loosePieces: 9, confidence: 'Low', note: expect.stringContaining('found nothing called "jar"'), outlines: { phrase: 'jar', view: 0 },
  });
  // Closed packs are not single pieces: the reader's numbers stay, marked for a check.
  expect(withOutlines({ ...item, fullCartons: 2, packSize: 12 }, 'sack', [4, 4])).toMatchObject({
    fullCartons: 2, loosePieces: 9, confidence: 'Low', note: expect.stringContaining('Full packs'),
  });
});

test('a reading without words for the outlines is kept, marked for a hand count', async () => {
  const server = await hoverServer();
  server.shelf.reading = { photoNote: '', items: [read({ lookFor: '  ' })] };
  const reply = await server.post('analyzeHover', { location: 'Shop shelf', images: [view(1), detail(1)], countViews: 1 });
  expect(reply.data.items[0]).toMatchObject({ loosePieces: 9, confidence: 'Low', note: expect.stringContaining('not counted by outlines') });
  expect(reply.data.items[0]).not.toHaveProperty('outlines');
  expect(server.shelf.asked).toEqual([]);
});

test('with the Mac off or never set up, a hover count fails in plain words and nothing falls back to Claude', async () => {
  const unset = await testServer();
  expect((await unset.post('analyzeHover', { location: 'Shop shelf', images: [view(1)], countViews: 1 })).error?.code).toBe('not_configured');

  const server = await hoverServer();
  server.shelf.failure = new AppError('counter_unavailable', 'The shelf counter on the Mac did not answer.');
  const reply = await server.post('analyzeHover', { location: 'Shop shelf', images: [view(1), detail(1)], countViews: 1 });
  expect(reply.error).toEqual({ code: 'counter_unavailable', message: 'The shelf counter on the Mac did not answer.' });
  expect(server.vision.questions).toEqual([]);
  expect(server.errors).toEqual([]);
});

test('the client hands the Mac the question with each photo labelled, and passes on why it could not read', async () => {
  const requests: { url: string; body: Record<string, unknown> }[] = [];
  let reply: Response = Response.json({ answer: { items: [] }, seconds: 31.2 });
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    requests.push({ url, body: JSON.parse(String(init.body)) });
    return reply;
  });
  const client = httpShelfClient(SHELF_SECRET);
  const question = { instructions: 'Read labels.', question: 'Read these.', images: [view(1), detail(1)], views: 1, schema: { type: 'object' }, effort: 'high' as const };

  expect(await client.read(ADDRESS, question)).toEqual({ items: [] });
  expect(requests).toEqual([{
    url: `${ADDRESS}/api/read`,
    body: {
      instructions: 'Read labels.', question: 'Read these.', schema: { type: 'object' },
      photos: [{ label: 'Photo 1, the count photo:', ...view(1) }, { label: 'Photo 2, a detail photo:', ...detail(1) }],
    },
  }]);

  const failure = () => client.read(ADDRESS, question).then(() => null, (error: AppError) => ({ code: error.code, message: error.message }));
  reply = Response.json({ detail: 'This Mac cannot read details. The Qwen model was not found.' }, { status: 503 });
  expect(await failure()).toEqual({ code: 'counter_unavailable', message: 'This Mac cannot read details. The Qwen model was not found.' });
  reply = Response.json({ answer: 'not a form' });
  expect((await failure())?.message).toContain('could not read');
});

test('a look, the moment the video ends, says what was counted in each view and sends the outlines of the fullest', async () => {
  const server = await hoverServer();
  server.shelf.reading = { lookFor: '  black   pump bottle ' };
  server.shelf.countFor = finds({ 'view 1': 12, 'view 2': 14, 'view 3': 13 });

  const reply = await server.post('hoverLook', { images: [view(1), view(2), view(3)] });
  expect(reply.ok).toBe(true);
  expect(reply.data).toMatchObject({ phrase: 'black pump bottle', counts: [12, 14, 13], view: 1 });
  expect(reply.data.answer.items).toHaveLength(14);
  expect(reply.data.answer.threshold).toBe(0.7);

  // The reader saw one view and was asked only for the words; SAM 3 was asked about every view.
  expect(server.shelf.read).toHaveLength(1);
  expect(server.shelf.read[0]?.question).toMatchObject({ images: [view(1)], schema: { required: ['lookFor'] } });
  expect(server.shelf.asked.map((asked) => asked.question.phrase)).toEqual(['black pump bottle', 'black pump bottle', 'black pump bottle']);
  expect(server.vision.questions).toEqual([]);

  server.shelf.reading = { lookFor: '' };
  expect((await server.post('hoverLook', { images: [view(1)] })).error).toMatchObject({ code: 'counter_unavailable', message: expect.stringContaining('could not tell what to count') });
  expect((await server.post('hoverLook', { images: [] })).error?.code).toBe('invalid_request');
  expect((await server.post('hoverLook', { images: Array.from({ length: 9 }, (_, n) => view(n)) })).error?.code).toBe('invalid_request');
});

test('with the count from the look, the close-ups are read and nothing is counted again', async () => {
  const server = await hoverServer();
  server.shelf.reading = { photoNote: '', items: [read({ lookFor: undefined, loosePieces: 9, note: '' })] };
  const images = [view(2), detail(1), detail(2), detail(3)];

  // The counter looked at the outlines and settled on 15.
  const checked = await server.post('analyzeHover', { location: 'Shop shelf', images, countViews: 1, counted: { phrase: 'black pump bottle', counts: [12, 14, 13], checked: 15 } });
  expect(checked.data.items).toEqual([expect.objectContaining({
    productCode: 'RG-BLK-500', loosePieces: 15, confidence: 'High', barcode: '6034000281958',
    note: 'Outlines counted 15 "black pump bottle", checked on the phone.', outlines: { phrase: 'black pump bottle', view: 0 },
  })]);
  // The reader was not asked for the words again, and SAM 3 was not asked at all.
  expect(server.shelf.read[0]?.question.schema).not.toMatchObject({ properties: { items: { items: { required: expect.arrayContaining(['lookFor']) } } } });
  expect(server.shelf.read[0]?.question.question).not.toContain('lookFor');
  expect(server.shelf.asked).toEqual([]);

  // The outlines were never opened: the look's own numbers stand, with how well its views agreed.
  const unseen = await server.post('analyzeHover', { location: 'Shop shelf', images, countViews: 1, counted: { phrase: 'black pump bottle', counts: [12, 14, 13], checked: null } });
  expect(unseen.data.items[0]).toMatchObject({ loosePieces: 14, confidence: 'Medium', note: expect.stringContaining('the most in one of 3 views (12, 14, 13)') });

  // A reader that recognised nothing still returns the count the person checked, as a new product to fill in.
  server.shelf.reading = { photoNote: 'Nothing readable.', items: [] };
  const blank = await server.post('analyzeHover', { location: 'Shop shelf', images, countViews: 1, counted: { phrase: 'jar', counts: [4], checked: 4 } });
  expect(blank.data).toMatchObject({ photoNote: 'Nothing readable.', items: [{ productCode: null, name: '', loosePieces: 4, confidence: 'High' }] });

  for (const counted of [{ phrase: '', counts: [1], checked: null }, { phrase: 'jar', counts: [], checked: null }, { phrase: 'jar', counts: [1.5], checked: null }, { phrase: 'jar', counts: [1], checked: -2 }, 'sixteen']) {
    expect((await server.post('analyzeHover', { location: 'Shop shelf', images, countViews: 1, counted })).error?.code, JSON.stringify(counted)).toBe('invalid_request');
  }
});

test('a request the tunnel drops at once is sent a second time, and a slow failure is not', async () => {
  let calls = 0;
  vi.stubGlobal('fetch', async () => {
    calls += 1;
    if (calls === 1) throw new TypeError('fetch failed');
    return Response.json({ items: [], threshold: 0.7 });
  });
  expect(await httpShelfClient(SHELF_SECRET).count(ADDRESS, { image: 'aGk=', phrase: 'jar', example: null })).toEqual({ items: [], threshold: 0.7 });
  expect(calls).toBe(2);

  vi.useFakeTimers();
  let slow = 0;
  vi.stubGlobal('fetch', async () => {
    slow += 1;
    vi.setSystemTime(Date.now() + 61_000);
    throw new DOMException('timed out', 'TimeoutError');
  });
  await expect(httpShelfClient(SHELF_SECRET).count(ADDRESS, { image: 'aGk=', phrase: 'jar', example: null })).rejects.toMatchObject({ code: 'counter_unavailable' });
  expect(slow).toBe(1);
  vi.useRealTimers();
});

test('details only: the Mac reads up to six close-ups of one item, and the count is left for a person', async () => {
  const server = await hoverServer();
  await server.post('setPhotoReader', { reader: 'local' });
  // The reader counted anyway, and named two products: the row keeps the first, with no count.
  server.shelf.reading = { photoNote: 'Clear labels.', items: [read({ loosePieces: 4, fullCartons: 1, packSize: 12 }), read({ productCode: 'OTHER' })] };
  const closeUps = [1, 2, 3].map(detail);

  const reply = await server.post('analyzeDetails', { location: 'Shop shelf', images: closeUps });
  expect(reply.ok).toBe(true);
  expect(reply.data).toEqual({
    photoNote: 'Clear labels.',
    items: [expect.objectContaining({ productCode: 'RG-BLK-500', barcode: '6034000281958', expiry: '2028-08', fullCartons: 0, packSize: null, loosePieces: 0, note: 'Back row partly hidden.' })],
  });
  expect(reply.data.items[0]).not.toHaveProperty('lookFor');

  // The reader saw only the close-ups, each named as one, and was told nothing is to be counted.
  const [{ question }] = server.shelf.read as [typeof server.shelf.read[number]];
  expect(question.images).toEqual(closeUps);
  expect(question.views).toBe(0);
  expect(question.question).toContain('RG-BLK-500');
  expect(question.question).toContain('Nothing is to be counted here');
  expect(question.question).toContain('Read the 3 photos.');
  expect(question.question).not.toContain('Count the stock');
  // Nothing was counted by outlines, and Claude was never asked.
  expect(server.shelf.asked).toEqual([]);
  expect(server.vision.questions).toEqual([]);
  expect(await server.db.execute('select * from claude_usage')).toHaveLength(0);
  expect((await server.post('dashboard')).data.vision).toEqual({ imagesToday: 3 });
});

test('details only: a product the Mac could not name still gets a row, and the photos are held to one to six', async () => {
  const server = await hoverServer();
  await server.post('setPhotoReader', { reader: 'local' });
  server.shelf.reading = { photoNote: 'Too blurred to read.', items: [] };
  const reply = await server.post('analyzeDetails', { location: 'Shop shelf', images: [detail(1)] });
  expect(reply.data.items).toEqual([expect.objectContaining({ productCode: null, loosePieces: 0, fullCartons: 0, packSize: null })]);

  for (const images of [[], [1, 2, 3, 4, 5, 6, 7].map(detail)]) {
    expect((await server.post('analyzeDetails', { location: 'Shop shelf', images })).error).toEqual({ code: 'invalid_request', message: 'Send 1 to 6 close-ups of the item.' });
  }
  expect((await server.post('analyzeDetails', { location: 'Nowhere', images: [detail(1)] })).error?.code).toBe('invalid_request');
});

test('details only: with the Mac chosen and off or never set up it fails in plain words, and nothing falls back to Claude', async () => {
  const unset = await testServer();
  await unset.post('setPhotoReader', { reader: 'local' });
  expect((await unset.post('analyzeDetails', { location: 'Shop shelf', images: [detail(1)] })).error?.code).toBe('not_configured');

  const server = await hoverServer();
  await server.post('setPhotoReader', { reader: 'local' });
  server.shelf.failure = new AppError('counter_unavailable', 'The shelf counter on the Mac did not answer.');
  expect((await server.post('analyzeDetails', { location: 'Shop shelf', images: [detail(1)] })).error).toEqual({ code: 'counter_unavailable', message: 'The shelf counter on the Mac did not answer.' });
  expect(server.vision.questions).toEqual([]);
});

test('close-ups sent without any stock are named as close-ups', async () => {
  const { photoLabel } = await import('../src/vision/model.ts');
  expect([0, 1, 2].map((index) => photoLabel(index, 0))).toEqual(['Close-up 1 of the item:', 'Close-up 2 of the item:', 'Close-up 3 of the item:']);
  expect(photoLabel(0, 1)).toBe('Photo 1, the count photo:');
});
