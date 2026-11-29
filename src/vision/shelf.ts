import { eq } from 'drizzle-orm';
import { shelfCounters } from '../db/schema.ts';
import type { Deps } from '../deps.ts';
import { AppError } from '../errors.ts';
import { sameSecret } from '../lib/secret.ts';
import { clip, isRecord } from '../lib/text.ts';
import { parseImage } from '../photos/store.ts';
import type { ShopContext } from '../shop/context.ts';

// The shelf counter: SAM 3 running on the shop's own Mac (the shelf-counter project), which finds
// every item in a photo that matches a few words or one marked example. A phone on the app's https
// page cannot call a computer on the shop's Wi-Fi, so the photo comes here and is passed on. The
// Mac says where it can be reached each time it starts (`registerShelfCounter`), because the free
// tunnel it uses gives it a new address every time.

export type ShelfItem = { box: [number, number, number, number]; score: number };
/** Every item found with its score, and the score at or above which the counter suggests counting one. */
export type ShelfAnswer = { items: ShelfItem[]; threshold: number };
export type ShelfQuestion = { image: string; phrase: string; example: number[] | null };
/** What asks the Mac. Plain HTTP in production; a stand-in in tests. */
export type ShelfClient = { count(url: string, question: ShelfQuestion): Promise<ShelfAnswer> };

/** A count takes a few seconds. Past this the Mac is asleep, off, or its tunnel has gone. */
const SHELF_TIMEOUT_MS = 30_000;
/** What the counter accepts at most (shelf-counter/counter/server.py). */
const MOST_PHRASE_CHARS = 60;
const MOST_ITEMS = 500;
const MOST_URL_CHARS = 300;

const OFF = 'The shelf counter on the Mac did not answer. Check that it is running there (uv run shelf-counter --online) and that the Mac is awake.';

export function httpShelfClient(secret: string): ShelfClient {
  return {
    async count(url, question) {
      let response: Response;
      try {
        response = await fetch(`${url}/api/count`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${secret}` },
          body: JSON.stringify(question),
          signal: AbortSignal.timeout(SHELF_TIMEOUT_MS),
        });
      } catch {
        throw new AppError('counter_unavailable', OFF);
      }
      const body: unknown = await response.json().catch(() => null);
      const said = isRecord(body) && typeof body.detail === 'string' ? clip(body.detail, 200) : '';
      // The counter's own words for a photo or example it could not use.
      if (response.status === 400 && said !== '') throw new AppError('invalid_request', said);
      if (response.status === 401) {
        throw new AppError('not_configured', 'The Mac\'s shelf counter refused the server. SHELF_COUNTER_SECRET must be the same on the Mac and on the server.');
      }
      if (!response.ok) throw new AppError('counter_unavailable', response.status === 500 && said !== '' ? said : OFF);
      return parseShelfAnswer(body);
    },
  };
}

/** The Mac's reply is checked before it reaches the app. */
export function parseShelfAnswer(body: unknown): ShelfAnswer {
  const number = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
  const items = isRecord(body) && Array.isArray(body.items) ? body.items : null;
  const valid = items !== null && isRecord(body) && number(body.threshold) && items.length <= MOST_ITEMS && items.every((item) =>
    isRecord(item) && number(item.score) && Array.isArray(item.box) && item.box.length === 4 && item.box.every(number));
  if (!valid) throw new AppError('counter_unavailable', 'The shelf counter sent an answer the server could not read. Stop it on the Mac and start it again.');
  return {
    items: (items as ShelfItem[]).map(({ box, score }) => ({ box, score })),
    threshold: (body as { threshold: number }).threshold,
  };
}

/** Where the counter says it is: an https address, or this computer's own for a server run beside it. */
function parseCounterUrl(value: unknown): string {
  const refuse = () => new AppError('invalid_request', 'The shelf counter\'s address must be an https address with nothing after the host.');
  if (typeof value !== 'string' || value.length > MOST_URL_CHARS) throw refuse();
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw refuse();
  }
  const local = url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !local) || url.username !== '' || url.password !== '' || url.pathname !== '/' || url.search !== '' || url.hash !== '') throw refuse();
  return url.origin;
}

/**
 * The Mac's counter saying where it can be reached. It proves itself with SHELF_COUNTER_SECRET,
 * which phones never hold: whoever sets this address is sent the shop's shelf photos.
 */
export async function registerShelfCounter(deps: Deps, shop: ShopContext, request: Record<string, unknown>): Promise<{ registered: true }> {
  const expected = deps.config.SHELF_COUNTER_SECRET;
  if (expected === '') throw new AppError('not_configured', 'This server is not set up for a shelf counter: SHELF_COUNTER_SECRET is not set.');
  if (!sameSecret(request.counterSecret, expected)) throw new AppError('unauthorized', 'Wrong or missing shelf counter secret.');
  const url = parseCounterUrl(request.url);
  await deps.db.insert(shelfCounters).values({ shopId: shop.id, url })
    .onConflictDoUpdate({ target: shelfCounters.shopId, set: { url, registeredAt: new Date() } });
  deps.log.info('A shelf counter registered its address.');
  return { registered: true };
}

export async function hasShelfCounter(deps: Deps, shop: ShopContext): Promise<boolean> {
  const rows = await deps.db.select({ shopId: shelfCounters.shopId }).from(shelfCounters).where(eq(shelfCounters.shopId, shop.id));
  return rows.length > 0;
}

/** A corner-to-corner box around one item, in the photo's pixels. The counter keeps it inside the photo. */
function parseExample(value: unknown): number[] | null {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value) || value.length !== 4 || !value.every((part) => typeof part === 'number' && Number.isFinite(part))) {
    throw new AppError('invalid_request', 'The marked item must be a box of four numbers.');
  }
  return value as number[];
}

/** Counts the items in one photo that match a few words, a marked example, or both. Nothing is saved. */
export async function shelfCount(deps: Deps, shop: ShopContext, request: Record<string, unknown>): Promise<ShelfAnswer> {
  const image = parseImage(request.image);
  const phrase = clip(request.phrase, MOST_PHRASE_CHARS);
  const example = parseExample(request.example);
  if (phrase === '' && example === null) throw new AppError('invalid_request', 'Say what to count, or mark one item on the photo.');

  const [counter] = await deps.db.select({ url: shelfCounters.url }).from(shelfCounters).where(eq(shelfCounters.shopId, shop.id));
  if (!counter) throw new AppError('not_configured', 'No shelf counter has been set up yet. Start it on the Mac with: uv run shelf-counter --online');
  return deps.shelf.count(counter.url, { image: image.data, phrase, example });
}
