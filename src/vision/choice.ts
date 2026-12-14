import { eq } from 'drizzle-orm';
import { photoReaders } from '../db/schema.ts';
import type { Deps } from '../deps.ts';
import { AppError } from '../errors.ts';
import type { ShopContext } from '../shop/context.ts';
import type { VisionQuestion } from './model.ts';
import { recordVisionRead } from './reads.ts';
import { shelfCounterUrl } from './shelf.ts';

// Who reads the shop's photos: Claude, or the free model on the shop's Mac. Claude reads until the
// admin switches to the Mac, on the app's Admin page or in the desktop app, and the admin switches
// back for the times the Mac is not serving its model. The app's secret is enough to switch: the
// choice is only between Claude, which stays under the daily limit, and the Mac that set itself up
// with SHELF_COUNTER_SECRET. A switch cannot send photos anywhere else.

export const READERS = ['claude', 'local'] as const;
export type Reader = (typeof READERS)[number];
export type PhotoReader = { reader: Reader; claudeFallback: boolean };

/** The reader now. Claude, where the admin has never switched. */
export async function photoReaderOf(deps: Deps, shop: ShopContext): Promise<PhotoReader> {
  const [row] = await deps.db.select({ reader: photoReaders.reader, claudeFallback: photoReaders.claudeFallback })
    .from(photoReaders).where(eq(photoReaders.shopId, shop.id));
  return row ? { reader: row.reader as Reader, claudeFallback: row.claudeFallback } : { reader: 'claude', claudeFallback: false };
}

/** The admin's switch, from the app's Admin page or the desktop app. */
export async function setPhotoReader(deps: Deps, shop: ShopContext, request: Record<string, unknown>): Promise<PhotoReader> {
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

/**
 * Asks the chosen reader. With the Mac chosen and the fallback on, Claude reads the photos when the
 * Mac cannot be reached or has not been set up; a photo the Mac refuses as unusable is not sent on.
 * `claude` asks Claude, counting the call against the daily limit; it is passed in so a count can
 * ask its own question of Claude.
 */
export async function askReader(
  deps: Deps,
  shop: ShopContext,
  question: VisionQuestion,
  claude: () => Promise<unknown>,
): Promise<{ answer: unknown; by: Reader }> {
  const choice = await photoReaderOf(deps, shop);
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
