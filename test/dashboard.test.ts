import { sql } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { adjustment, countRow, saveCounts, testServer } from './harness.ts';

test('the admin page gets the stock, who entered what, and how the Sheet and Claude are doing', async () => {
  const server = await testServer({ dailyLimit: 200 });
  // The harness starts with one photo count: 8 RG-YEL on the shop shelf.
  expect((await server.post('saveCounts', saveCounts([countRow({ loosePieces: 5, confidence: 'Low' })], { counter: 'Kofi' }))).ok).toBe(true);
  expect((await server.post('adjust', adjustment({ type: 'remove', quantity: 2, reason: 'Expired', counter: 'Ama' }))).ok).toBe(true);

  const reply = await server.post('dashboard');
  expect(reply.ok).toBe(true);
  const data = reply.data;

  expect(data.countDate).toBe('2026-11-23');
  expect(data.today).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  expect(data.stock.map((row: { code: string; total: number }) => [row.code, row.total])).toEqual([['RG-BLK-500', 5], ['RG-YEL', 6]]);
  expect([...data.countedCodes].sort()).toEqual(['RG-BLK-500', 'RG-YEL']);

  // Newest first, photo counts and entries by hand together.
  expect(data.recent.slice(0, 2)).toMatchObject([
    { kind: 'remove', counter: 'Ama', code: 'RG-YEL', location: 'Shop shelf', pieces: 2, confidence: null, note: 'Expired' },
    { kind: 'count', counter: 'Kofi', code: 'RG-BLK-500', location: 'Shop shelf', pieces: 5, confidence: 'Low' },
  ]);
  const kofi = data.counters.find((entry: { counter: string }) => entry.counter === 'Kofi');
  expect(kofi).toMatchObject({ entries: 1, products: 1, today: 1 });
  expect(Number.isNaN(Date.parse(kofi.lastAt))).toBe(false);

  // Both saves are queued for the Sheet and not sent yet, but only just: the Sheet is not late.
  expect(data.sheet).toMatchObject({ waiting: 2, refused: 0, late: false });
  expect(data.claude).toEqual({ usedToday: 0, dailyLimit: 200 });
});

test('the admin page says when the Sheet has stopped following, or refused a change', async () => {
  const server = await testServer();
  expect((await server.post('adjust', adjustment())).ok).toBe(true);
  await server.db.execute(sql`update sheet_outbox set created_at = now() - interval '1 hour', last_error = 'unreachable'`);
  await server.db.execute(sql`insert into sheet_outbox (payload, failed_at, last_error) values ('{}', now(), 'sheet_full')`);

  const { sheet } = (await server.post('dashboard')).data;
  expect(sheet).toEqual({ waiting: 1, refused: 1, late: true, lastError: 'unreachable' });
});
