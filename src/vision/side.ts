import { waitUntil } from '@vercel/functions';
import { eq, sql } from 'drizzle-orm';
import { countReadings } from '../db/schema.ts';
import type { Deps } from '../deps.ts';
import { isRecord } from '../lib/text.ts';
import type { EncodedImage } from '../photos/store.ts';
import type { ShopContext } from '../shop/context.ts';
import type { CountedItem } from './reader.ts';

// The side-by-side test. Every count photo Claude reads is also counted by SAM 3, in the background,
// and both answers are kept in count_readings. The counter never waits for SAM 3 and never sees its
// answer, and nothing it does can stop a count being read or saved.

export type SideAnswer = {
  /** One entry per phrase sent, with SAM 3's count in each view. */
  results: { phrase: string; counts: number[] }[];
  seconds: number;
};

/** Something that counts the pieces matching each phrase in each photo. SAM 3 on Modal; a stand-in in tests. */
export type SideCounter = { count(images: readonly EncodedImage[], phrases: readonly string[]): Promise<SideAnswer> };

/** Long enough for Modal to start a container and load the model when none is running. */
const SAM3_TIMEOUT_MS = 180_000;
/** What the service accepts at most (vision-lab/service.py). */
const MOST_PHRASES = 12;
const MOST_PHRASE_CHARS = 60;

export function sam3Counter(url: string, secret: string): SideCounter {
  return {
    async count(images, phrases) {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${secret}` },
        body: JSON.stringify({ phrases, images: images.map((image) => image.data) }),
        signal: AbortSignal.timeout(SAM3_TIMEOUT_MS),
      });
      if (!response.ok) throw new Error(`SAM 3 replied ${response.status}`);
      return parseSideAnswer(await response.json(), phrases.length, images.length);
    },
  };
}

/** The reply is checked before it is stored: one count per view for each phrase sent. */
export function parseSideAnswer(body: unknown, phrases: number, views: number): SideAnswer {
  const results = isRecord(body) && Array.isArray(body.results) ? body.results : null;
  const valid = results !== null && results.length === phrases && results.every((result) =>
    isRecord(result) && typeof result.phrase === 'string' && Array.isArray(result.counts) && result.counts.length === views
    && result.counts.every((count) => Number.isInteger(count) && (count as number) >= 0));
  if (!valid || !isRecord(body)) throw new Error('SAM 3 sent an answer of the wrong shape');
  return {
    results: (results as { phrase: string; counts: number[] }[]).map(({ phrase, counts }) => ({ phrase, counts })),
    seconds: typeof body.seconds === 'number' ? body.seconds : 0,
  };
}

/**
 * Keeps Claude's reading and starts SAM 3 on the same views. Returns the reading's ID for the app to
 * send back with the save, or null when there is nothing SAM 3 could look for. Never throws: the test
 * must not get in the way of a count.
 */
export async function startSideCount(
  deps: Deps, shop: ShopContext, model: string, items: readonly CountedItem[], views: readonly EncodedImage[],
): Promise<string | null> {
  const counter = deps.sideCounter;
  if (!counter) return null;
  // Only listed products: a new product gets its code when it is saved, so it could not be matched up.
  const phrases = [...new Set(items.filter((item) => item.productCode !== null).map((item) => item.lookFor.slice(0, MOST_PHRASE_CHARS).trim()))]
    .filter((phrase) => phrase !== '').slice(0, MOST_PHRASES);
  if (phrases.length === 0) return null;

  let readingId: string;
  try {
    const claude = items.map(({ productCode, lookFor, fullCartons, packSize, loosePieces, confidence }) => ({ productCode, lookFor, fullCartons, packSize, loosePieces, confidence }));
    const [row] = await deps.db.insert(countReadings)
      .values({ shopId: shop.id, views: views.length, claudeModel: model, claude })
      .returning({ id: countReadings.id });
    readingId = (row as { id: string }).id;
  } catch (error) {
    deps.log.error('The side-by-side reading could not be stored', error);
    return null;
  }

  const sideCount = async () => {
    try {
      const answer = await counter.count(views, phrases);
      await deps.db.update(countReadings).set({ sam3: answer.results, sam3Seconds: Math.round(answer.seconds) }).where(eq(countReadings.id, readingId));
    } catch (error) {
      const message = error instanceof Error ? error.message.slice(0, 300) : 'failed';
      deps.log.error(`SAM 3 did not count reading ${readingId}: ${message}`);
      await deps.db.update(countReadings).set({ sam3Error: message }).where(eq(countReadings.id, readingId)).catch(() => {});
    }
  };
  // Where the host stops the server once the reply is out, this asks it to wait for SAM 3.
  waitUntil(sideCount());
  return readingId;
}

type ClaudeItem = { productCode: string | null; lookFor: string; fullCartons: number; loosePieces: number };
type ComparedRow = { claude: ClaudeItem[]; sam3: { phrase: string; counts: number[] }[] | null; code: string; full_cartons: number; loose_pieces: number };
type ReadingTotals = { readings: number; waiting: number; failed: number; last_error: string | null };

/**
 * How Claude and SAM 3 compare with what counters saved. A saved count is compared only when its
 * photo showed one product and it is loose pieces on both sides: SAM 3 counts what it is told to
 * look for, so it cannot tell two products of the same shape apart, and it does not read cartons.
 */
export async function readSideBySide(deps: Deps, shop: ShopContext) {
  const [[totals], rows] = await Promise.all([
    deps.db.execute(sql`
      select count(*)::int as readings,
             count(*) filter (where sam3 is null and sam3_error = '')::int as waiting,
             count(*) filter (where sam3_error <> '')::int as failed,
             (array_agg(sam3_error order by created_at desc) filter (where sam3_error <> ''))[1] as last_error
      from count_readings where shop_id = ${shop.id}
    `) as unknown as Promise<ReadingTotals[]>,
    deps.db.execute(sql`
      select r.claude, r.sam3, p.code, c.full_cartons, c.loose_pieces
      from photo_counts c
      join count_readings r on r.id = c.reading_id
      join products p on p.id = c.product_id
      where r.shop_id = ${shop.id} and r.sam3 is not null
    `) as unknown as Promise<ComparedRow[]>,
  ]);

  const tally = { compared: 0, claudeExact: 0, claudeOff: 0, sam3Exact: 0, sam3Off: 0, changed: 0, sam3HadChange: 0, mixed: 0 };
  for (const row of rows) {
    const item = row.claude.find((entry) => entry.productCode === row.code);
    const found = item && row.sam3?.find((result) => result.phrase === item.lookFor.trim());
    if (!item || !found || found.counts.length === 0) continue;
    if (row.claude.length > 1) {
      tally.mixed += 1;
      continue;
    }
    if (row.full_cartons > 0 || item.fullCartons > 0) continue;
    const saved = row.loose_pieces;
    // Seen from several sides, the view that shows the most is the one that hides the least.
    const sam3 = Math.max(...found.counts);
    tally.compared += 1;
    tally.claudeExact += Number(item.loosePieces === saved);
    tally.claudeOff += Math.abs(item.loosePieces - saved);
    tally.sam3Exact += Number(sam3 === saved);
    tally.sam3Off += Math.abs(sam3 - saved);
    if (item.loosePieces !== saved) {
      tally.changed += 1;
      tally.sam3HadChange += Number(sam3 === saved);
    }
  }
  return {
    enabled: deps.sideCounter !== undefined,
    readings: totals?.readings ?? 0,
    waiting: totals?.waiting ?? 0,
    failed: totals?.failed ?? 0,
    lastError: totals?.last_error ?? null,
    ...tally,
  };
}
