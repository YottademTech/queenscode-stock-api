import { eq } from 'drizzle-orm';
import { photoReaders } from '../db/schema.ts';
import type { Deps } from '../deps.ts';
import { AppError } from '../errors.ts';
import { sameSecret } from '../lib/secret.ts';
import type { ShopContext } from '../shop/context.ts';
import type { VisionQuestion } from './model.ts';
import { recordVisionRead } from './reads.ts';
import { hasShelfCounter, shelfCounterUrl } from './shelf.ts';

// Who reads the shop's photos: Claude, or the free model on the shop's Mac. The owner chooses in the
// desktop app, which proves itself with SHELF_COUNTER_SECRET: phones hold only the app's secret, so
// no phone can switch the shop to the paid reader, or send its photos elsewhere.

export const READERS = ['claude', 'local'] as const;
export type Reader = (typeof READERS)[number];
/** `auto`: nothing chosen yet. Labels go to the Mac when one is set up and counts to Claude, as before. */
export type PhotoReader = { reader: Reader | 'auto'; claudeFallback: boolean };

/** What a read is for: they differ only while nothing is chosen. */
export type ReadKind = 'label' | 'count';

export async function photoReaderOf(deps: Deps, shop: ShopContext): Promise<PhotoReader> {
  const [row] = await deps.db.select({ reader: photoReaders.reader, claudeFallback: photoReaders.claudeFallback })
    .from(photoReaders).where(eq(photoReaders.shopId, shop.id));
  return row ? { reader: row.reader as Reader, claudeFallback: row.claudeFallback } : { reader: 'auto', claudeFallback: false };
}

/** The owner's desktop app setting the reader. */
export async function setPhotoReader(deps: Deps, shop: ShopContext, request: Record<string, unknown>): Promise<PhotoReader> {
  const expected = deps.config.SHELF_COUNTER_SECRET;
  if (expected === '') throw new AppError('not_configured', 'This server cannot take the choice: SHELF_COUNTER_SECRET is not set.');
  if (!sameSecret(request.counterSecret, expected)) throw new AppError('unauthorized', 'Wrong or missing shelf counter key.');
  if (!READERS.includes(request.reader as Reader)) throw new AppError('invalid_request', 'The reader must be "claude" or "local".');
  if (request.claudeFallback !== undefined && typeof request.claudeFallback !== 'boolean') {
    throw new AppError('invalid_request', 'claudeFallback must be true or false.');
  }
  const choice = { reader: request.reader as Reader, claudeFallback: request.claudeFallback === true };
  await deps.db.insert(photoReaders).values({ shopId: shop.id, ...choice })
    .onConflictDoUpdate({ target: photoReaders.shopId, set: { ...choice, setAt: new Date() } });
  deps.log.info(`The photo reader was set to ${choice.reader}${choice.claudeFallback ? ', with Claude when the Mac cannot answer' : ''}.`);
  return choice;
}

/** Which reader takes this read, before any fallback. */
async function chosenReader(deps: Deps, shop: ShopContext, kind: ReadKind): Promise<PhotoReader & { reader: Reader }> {
  const choice = await photoReaderOf(deps, shop);
  if (choice.reader !== 'auto') return { reader: choice.reader, claudeFallback: choice.claudeFallback };
  // Nothing chosen: what the server did before there was a choice.
  const local = kind === 'label' && await hasShelfCounter(deps, shop);
  return { reader: local ? 'local' : 'claude', claudeFallback: false };
}

/**
 * Asks the chosen reader. With the Mac chosen and the fallback on, Claude reads the photos when the
 * Mac cannot be reached or has not been set up; a photo the Mac refuses as unusable is not sent on.
 * `claude` asks Claude, counting the call against the daily limit; it is passed in so a count can
 * ask its own question of Claude.
 */
export async function askReader(
  deps: Deps,
  shop: ShopContext,
  kind: ReadKind,
  question: VisionQuestion,
  claude: () => Promise<unknown>,
): Promise<{ answer: unknown; by: Reader }> {
  const choice = await chosenReader(deps, shop, kind);
  if (choice.reader === 'claude') return { answer: await claude(), by: 'claude' };
  try {
    const answer = await deps.shelf.read(await shelfCounterUrl(deps, shop), question);
    await recordVisionRead(deps, shop, question.images.length);
    return { answer, by: 'local' };
  } catch (error) {
    const macDown = error instanceof AppError && (error.code === 'counter_unavailable' || error.code === 'not_configured');
    if (!choice.claudeFallback || !macDown) throw error;
    deps.log.info('The Mac could not read a photo, so Claude read it.');
    return { answer: await claude(), by: 'claude' };
  }
}
