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
