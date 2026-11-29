import { afterEach, expect, test, vi } from 'vitest';
import { shelfCounters } from '../src/db/schema.ts';
import { AppError } from '../src/errors.ts';
import { httpShelfClient, parseShelfAnswer, type ShelfAnswer } from '../src/vision/shelf.ts';
import { PHOTO, SHELF_SECRET, testServer } from './harness.ts';

const ADDRESS = 'https://quiet-river-example.trycloudflare.com';
const found: ShelfAnswer = { items: [{ box: [1, 2, 30, 40], score: 0.93 }, { box: [50, 2, 80, 40], score: 0.41 }], threshold: 0.7 };
const register = (url: string = ADDRESS, counterSecret: unknown = SHELF_SECRET) => ({ url, counterSecret });

afterEach(() => vi.unstubAllGlobals());

test('the Mac registers its address, and a photo from the app is passed on to it', async () => {
  const server = await testServer();
  expect((await server.post('bootstrap')).data.shelfCounter).toBe(false);
  expect((await server.post('bootstrap')).data.actions).toContain('shelfCount');

  expect((await server.post('registerShelfCounter', register())).data).toEqual({ registered: true });
  expect((await server.post('bootstrap')).data.shelfCounter).toBe(true);

  server.shelf.answer = found;
  const reply = await server.post('shelfCount', { image: PHOTO, phrase: '  white   pump bottle ', example: [10, 20, 60, 90] });
  expect(reply).toEqual({ ok: true, data: found });
  expect(server.shelf.asked).toEqual([{ url: ADDRESS, question: { image: PHOTO.data, phrase: 'white pump bottle', example: [10, 20, 60, 90] } }]);

  // Started again, the Mac has a new address, which replaces the old one.
  const next = 'https://other-hill-example.trycloudflare.com';
  expect((await server.post('registerShelfCounter', register(`${next}/`))).ok).toBe(true);
  expect(await server.db.select({ url: shelfCounters.url }).from(shelfCounters)).toEqual([{ url: next }]);
  await server.post('shelfCount', { image: PHOTO, phrase: 'jar' });
  expect(server.shelf.asked[1]).toEqual({ url: next, question: { image: PHOTO.data, phrase: 'jar', example: null } });
});

test('only the holder of the counter secret can say where photos are sent', async () => {
  const server = await testServer();
  for (const secret of ['', 'wrong', undefined, 123]) {
    // Spelt out: an undefined argument would fall back to the helper's own, correct, secret.
    expect((await server.post('registerShelfCounter', { url: ADDRESS, counterSecret: secret })).error?.code, String(secret)).toBe('unauthorized');
  }
  for (const url of ['http://example.com', 'ftp://example.com', 'https://user:pass@example.com', 'https://example.com/path', 'https://example.com/?a=1', 'not an address', 12, `https://${'a'.repeat(300)}.com`]) {
    expect((await server.post('registerShelfCounter', { url, counterSecret: SHELF_SECRET })).error?.code, String(url)).toBe('invalid_request');
  }
  expect(await server.db.select().from(shelfCounters)).toEqual([]);
  // A server run beside the counter on the same computer may reach it without https.
  expect((await server.post('registerShelfCounter', register('http://localhost:8765'))).ok).toBe(true);

  const closed = await testServer({ shelfSecret: '' });
  expect((await closed.post('registerShelfCounter', register(ADDRESS, ''))).error?.code).toBe('not_configured');
});

test('a count says what is wrong before the Mac is asked', async () => {
  const server = await testServer();
  expect((await server.post('shelfCount', { image: PHOTO, phrase: 'jar' })).error).toMatchObject({ code: 'not_configured', message: expect.stringContaining('uv run shelf-counter --online') });

  await server.post('registerShelfCounter', register());
  expect((await server.post('shelfCount', { image: PHOTO, phrase: '  ' })).error?.message).toContain('Say what to count');
  expect((await server.post('shelfCount', { phrase: 'jar' })).error?.code).toBe('invalid_request');
  for (const example of [[1, 2, 3], [1, 2, 3, 'x'], 'box', [1, 2, 3, null]]) {
    expect((await server.post('shelfCount', { image: PHOTO, example })).error?.message, JSON.stringify(example)).toContain('four numbers');
  }
  expect(server.shelf.asked).toEqual([]);
});

test('a Mac that is off is reported in plain words, not as a server fault', async () => {
  const server = await testServer();
  await server.post('registerShelfCounter', register());
  server.shelf.failure = new AppError('counter_unavailable', 'The shelf counter on the Mac did not answer.');
  const reply = await server.raw(JSON.stringify({ secret: server.deps.config.APP_SECRET, action: 'shelfCount', image: PHOTO, phrase: 'jar' }));
  expect(reply.status).toBe(503);
  expect(await reply.json()).toEqual({ ok: false, error: { code: 'counter_unavailable', message: 'The shelf counter on the Mac did not answer.' } });
  expect(server.errors).toEqual([]);
});

test('the client shows the Mac the secret and turns its replies into ones the app understands', async () => {
  const requests: { url: string; authorization: string | null; body: unknown }[] = [];
  let reply: Response | Error = Response.json(found);
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    requests.push({ url, authorization: new Headers(init.headers).get('authorization'), body: JSON.parse(String(init.body)) });
    if (reply instanceof Error) throw reply;
    return reply;
  });
  const client = httpShelfClient(SHELF_SECRET);
  const question = { image: PHOTO.data, phrase: 'jar', example: null };

  expect(await client.count(ADDRESS, question)).toEqual(found);
  expect(requests).toEqual([{ url: `${ADDRESS}/api/count`, authorization: `Bearer ${SHELF_SECRET}`, body: question }]);

  const failure = async () => client.count(ADDRESS, question).then(() => null, (error: AppError) => ({ code: error.code, message: error.message }));
  reply = new TypeError('fetch failed');
  expect(await failure()).toMatchObject({ code: 'counter_unavailable', message: expect.stringContaining('did not answer') });
  reply = new Response('<html>Bad gateway</html>', { status: 502 });
  expect((await failure())?.code).toBe('counter_unavailable');
  reply = Response.json({ detail: 'That box is too small. Drag it around one whole item.' }, { status: 400 });
  expect(await failure()).toEqual({ code: 'invalid_request', message: 'That box is too small. Drag it around one whole item.' });
  reply = Response.json({ detail: 'This phone is not connected.' }, { status: 401 });
  expect(await failure()).toMatchObject({ code: 'not_configured', message: expect.stringContaining('SHELF_COUNTER_SECRET') });
  reply = Response.json({ detail: 'The Mac could not count this photo (RuntimeError). Its window shows why.' }, { status: 500 });
  expect((await failure())?.message).toContain('RuntimeError');
  reply = Response.json({ items: 'none' });
  expect((await failure())?.message).toContain('could not read');
});

test('an answer of the wrong shape is refused', () => {
  expect(parseShelfAnswer(found)).toEqual(found);
  for (const body of [null, {}, { items: [] }, { items: [{ box: [1, 2, 3], score: 1 }], threshold: 0.7 }, { items: [{ box: [1, 2, 3, 'x'], score: 1 }], threshold: 0.7 }, { items: [{ box: [1, 2, 3, 4] }], threshold: 0.7 }]) {
    expect(() => parseShelfAnswer(body), JSON.stringify(body)).toThrow('could not read');
  }
});
