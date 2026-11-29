import { eq } from 'drizzle-orm';
import { expect, test, vi } from 'vitest';
import { countReadings, photoCounts } from '../src/db/schema.ts';
import type { EncodedImage } from '../src/photos/store.ts';
import { parseSideAnswer, type SideCounter } from '../src/vision/side.ts';
import { PHOTO, countRow, noDetails, saveCounts, testServer } from './harness.ts';

const item = (overrides: Record<string, unknown> = {}) => ({
  ...noDetails, otherDetails: [], productCode: 'RG-BLK-500', fullCartons: 0, packSize: 0, loosePieces: 11, confidence: 'Medium', note: '', lookFor: 'black pump bottle', ...overrides,
});

/** A stand-in for SAM 3 that answers with the given counts, one per view. */
function sam3(counts: number[] | Error) {
  const calls: { images: readonly EncodedImage[]; phrases: readonly string[] }[] = [];
  const counter: SideCounter = {
    async count(images, phrases) {
      calls.push({ images, phrases });
      if (counts instanceof Error) throw counts;
      return { results: phrases.map((phrase) => ({ phrase, counts })), seconds: 1.4 };
    },
  };
  return { counter, calls };
}

const settled = (server: Awaited<ReturnType<typeof testServer>>) => vi.waitFor(async () => {
  const [reading] = await server.db.select().from(countReadings);
  if (!reading || (reading.sam3 === null && reading.sam3Error === '')) throw new Error('SAM 3 has not answered yet');
  return reading;
});

test('SAM 3 counts the views Claude read, and the dashboard compares both with what the counter saved', async () => {
  const side = sam3([9, 12]);
  const server = await testServer({ sideCounter: side.counter });
  server.vision.answer = { photoNote: '', items: [item()] };
  const views = [{ ...PHOTO, data: 'dmlldzE=' }, { ...PHOTO, data: 'dmlldzI=' }];

  // Two views from a video and one detail photo.
  const reply = await server.post('analyzeCount', { location: 'Shop shelf', images: [...views, PHOTO], countViews: 2 });
  expect(reply.ok).toBe(true);
  expect(reply.data.items[0]).not.toHaveProperty('lookFor');
  expect(reply.data.readingId).toMatch(/^[0-9a-f-]{36}$/);
  expect(server.vision.questions[0]?.schema).toMatchObject({ properties: { items: { items: { required: expect.arrayContaining(['lookFor']) } } } });

  const reading = await settled(server);
  expect(side.calls).toEqual([{ images: views, phrases: ['black pump bottle'] }]);
  expect(reading).toMatchObject({ views: 2, claudeModel: 'claude-test', sam3: [{ phrase: 'black pump bottle', counts: [9, 12] }], sam3Seconds: 1 });

  // The counter changed Claude's 11 to 12, the number SAM 3 found in its fuller view.
  expect((await server.post('saveCounts', saveCounts([countRow({ loosePieces: 12, readingId: reply.data.readingId })]))).ok).toBe(true);
  const [saved] = await server.db.select().from(photoCounts).where(eq(photoCounts.readingId, reply.data.readingId));
  expect(saved?.loosePieces).toBe(12);

  expect((await server.post('dashboard')).data.sideBySide).toEqual({
    enabled: true, readings: 1, waiting: 0, failed: 0, lastError: null,
    compared: 1, claudeExact: 0, claudeOff: 1, sam3Exact: 1, sam3Off: 0, changed: 1, sam3HadChange: 1, mixed: 0,
  });
});

test('a SAM 3 failure is recorded and never gets in the way of a count', async () => {
  const side = sam3(new Error('SAM 3 replied 503'));
  const server = await testServer({ sideCounter: side.counter });
  server.vision.answer = { photoNote: '', items: [item()] };

  const reply = await server.post('analyzeCount', { location: 'Shop shelf', image: PHOTO });
  expect(reply.ok).toBe(true);
  expect((await settled(server)).sam3Error).toBe('SAM 3 replied 503');
  expect(server.errors.some((message) => message.includes('SAM 3 replied 503'))).toBe(true);
  expect((await server.post('dashboard')).data.sideBySide).toMatchObject({ readings: 1, failed: 1, lastError: 'SAM 3 replied 503', compared: 0 });

  // A link that is not a reading's ID is dropped, not refused: it is only for the test.
  expect((await server.post('saveCounts', saveCounts([countRow({ readingId: 'not-an-id' })]))).ok).toBe(true);
  expect((await server.db.select().from(photoCounts)).every((row) => row.readingId === null)).toBe(true);
});

test('nothing is sent to SAM 3 for products not in the list, or when the test is off', async () => {
  const side = sam3([3]);
  const server = await testServer({ sideCounter: side.counter });
  server.vision.answer = { photoNote: '', items: [item({ productCode: 'unknown', name: 'New lotion' })] };
  expect((await server.post('analyzeCount', { location: 'Shop shelf', image: PHOTO })).data.readingId).toBeUndefined();
  expect(side.calls).toEqual([]);

  const off = await testServer();
  off.vision.answer = { photoNote: '', items: [item()] };
  expect((await off.post('analyzeCount', { location: 'Shop shelf', image: PHOTO })).data.readingId).toBeUndefined();
  // Claude is not asked for what to look for when nothing will look.
  expect(JSON.stringify(off.vision.questions[0]?.schema)).not.toContain('lookFor');
  expect((await off.post('dashboard')).data.sideBySide).toMatchObject({ enabled: false, readings: 0 });
});

test("SAM 3's answer is checked before it is stored", () => {
  expect(parseSideAnswer({ results: [{ phrase: 'tin', counts: [2, 3] }], seconds: 2 }, 1, 2)).toEqual({ results: [{ phrase: 'tin', counts: [2, 3] }], seconds: 2 });
  expect(() => parseSideAnswer({ results: [{ phrase: 'tin', counts: [2] }] }, 1, 2)).toThrow('wrong shape');
  expect(() => parseSideAnswer({ results: [{ phrase: 'tin', counts: [-1, 2.5] }] }, 1, 2)).toThrow('wrong shape');
  expect(() => parseSideAnswer('<html>', 1, 1)).toThrow('wrong shape');
});
