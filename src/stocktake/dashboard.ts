import { sql } from 'drizzle-orm';
import type { Deps } from '../deps.ts';
import { AppError } from '../errors.ts';
import { isoDay } from '../lib/text.ts';
import type { ShopContext } from '../shop/context.ts';
import { readVisionReads } from '../vision/reads.ts';
import { readSideBySide } from '../vision/side.ts';
import { readStock } from './stock.ts';

/** The newest entries the admin page lists. Older ones are in the Sheet's Counts and Adjustments tabs. */
const RECENT_ENTRIES = 60;
/** The most entries one day's list holds. A full day of counting is a few hundred. */
const DAY_ENTRIES = 600;
/** A change still waiting after this long means the Sheet has stopped following. */
const SHEET_LATE_MS = 10 * 60_000;

export type Entry = {
  at: string;
  /** count is a photo count; the others are entries made by hand. */
  kind: 'count' | 'correct' | 'add' | 'remove';
  counter: string;
  code: string;
  name: string;
  location: string;
  pieces: number;
  /** For a photo count only. */
  confidence: string | null;
  /** The reason given by hand, or the note on a photo count. */
  note: string;
};

type EntryRow = Omit<Entry, 'at'> & { at: Date };
type CounterRow = { counter: string; entries: number; products: number; today: number; last_at: Date };
type SheetRow = { waiting: number; refused: number; oldest_waiting: Date | null; last_error: string | null };

/**
 * What the admin page shows of the open stocktake, read in one go: the stock, who has entered what
 * and when, whether the Sheet is keeping up, and how much of today's Claude allowance is used.
 * It only reads; every number in it can be found in the ledger.
 */
export async function readDashboard(deps: Deps, shop: ShopContext) {
  const stocktake = shop.stocktake.id;
  const today = isoDay(new Date(), shop.timeZone);

  const entries = entriesOf(stocktake);

  const [stock, recent, counters, counted, [sheet], [usage], sideBySide, vision] = await Promise.all([
    readStock(deps.db, shop),
    deps.db.execute(sql`
      select e.at, e.kind, e.counter, p.code, p.name, l.name as location, e.pieces, e.confidence, e.note
      from (${entries}) e
      join products p on p.id = e.product_id
      join locations l on l.id = e.location_id
      order by e.at desc
      limit ${RECENT_ENTRIES}
    `) as unknown as Promise<EntryRow[]>,
    deps.db.execute(sql`
      select e.counter, count(*)::int as entries, count(distinct e.product_id)::int as products,
             count(*) filter (where (e.at at time zone ${shop.timeZone})::date = ${today}::date)::int as today,
             max(e.at) as last_at
      from (${entries}) e
      group by e.counter
      order by last_at desc
    `) as unknown as Promise<CounterRow[]>,
    deps.db.execute(sql`
      select distinct p.code
      from (${entries}) e join products p on p.id = e.product_id
      where p.deleted_at is null
    `) as unknown as Promise<{ code: string }[]>,
    deps.db.execute(sql`
      select count(*) filter (where delivered_at is null and failed_at is null)::int as waiting,
             count(*) filter (where failed_at > now() - interval '30 days')::int as refused,
             min(created_at) filter (where delivered_at is null and failed_at is null) as oldest_waiting,
             (select last_error from sheet_outbox
              where delivered_at is null and failed_at is null order by id limit 1) as last_error
      from sheet_outbox
      where delivered_at is null or failed_at is not null
    `) as unknown as Promise<SheetRow[]>,
    deps.db.execute(sql`select calls from claude_usage where day = (now() at time zone 'utc')::date`) as unknown as Promise<{ calls: number }[]>,
    readSideBySide(deps, shop),
    readVisionReads(deps, shop, today),
  ]);

  const oldestWaiting = sheet?.oldest_waiting ? new Date(sheet.oldest_waiting) : null;
  return {
    countDate: shop.stocktake.countDate,
    today,
    stock: stock.rows,
    countedCodes: counted.map((row) => row.code),
    recent: recent.map((row): Entry => ({ ...row, at: new Date(row.at).toISOString(), pieces: Number(row.pieces) })),
    counters: counters.map((row) => ({
      counter: row.counter, entries: row.entries, products: row.products, today: row.today, lastAt: new Date(row.last_at).toISOString(),
    })),
    sheet: {
      waiting: sheet?.waiting ?? 0,
      /** Changes the Sheet refused for good in the last 30 days: the database has them, the Sheet does not. */
      refused: sheet?.refused ?? 0,
      /** True when a change has waited long enough that the Sheet has stopped following. */
      late: oldestWaiting !== null && Date.now() - oldestWaiting.getTime() > SHEET_LATE_MS,
      lastError: sheet?.last_error ?? null,
    },
    claude: { usedToday: usage?.calls ?? 0, dailyLimit: deps.config.CLAUDE_DAILY_CALL_LIMIT },
    /** The test of SAM 3 against Claude, compared with what counters saved. */
    sideBySide,
    /** How many images the shop's own computer vision has read today. */
    vision,
  };
}

/** Photo counts and entries by hand side by side, as one list of what was done in a stocktake. */
function entriesOf(stocktake: string) {
  return sql`
    select c.created_at as at, 'count' as kind, c.counter, c.product_id, c.location_id,
           (c.full_cartons * coalesce(c.pack_size, p.pack_size, 0) + c.loose_pieces)::int as pieces,
           c.confidence, c.note
    from photo_counts c join products p on p.id = c.product_id
    where c.stocktake_id = ${stocktake}
    union all
    select a.created_at, a.kind, a.counter, a.product_id, a.location_id, a.quantity, null, a.reason
    from adjustments a
    where a.stocktake_id = ${stocktake}
  `;
}

/**
 * Everything entered in the open stocktake on one day, by the shop's clock, the newest first: for
 * the admin page's calendar, which reaches days the newest entries alone no longer show.
 */
export async function readEntriesOn(deps: Deps, shop: ShopContext, request: Record<string, unknown>): Promise<{ day: string; entries: Entry[] }> {
  const day = request.day;
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(Date.parse(`${day}T00:00:00Z`))) {
    throw new AppError('invalid_request', 'Choose a day.');
  }
  const rows = await deps.db.execute(sql`
    select e.at, e.kind, e.counter, p.code, p.name, l.name as location, e.pieces, e.confidence, e.note
    from (${entriesOf(shop.stocktake.id)}) e
    join products p on p.id = e.product_id
    join locations l on l.id = e.location_id
    where (e.at at time zone ${shop.timeZone})::date = ${day}::date
    order by e.at desc
    limit ${DAY_ENTRIES}
  `) as unknown as EntryRow[];
  return { day, entries: rows.map((row): Entry => ({ ...row, at: new Date(row.at).toISOString(), pieces: Number(row.pieces) })) };
}
