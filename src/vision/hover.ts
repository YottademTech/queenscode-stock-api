import type { Deps } from '../deps.ts';
import { oneOf } from '../lib/validate.ts';
import type { EncodedImage } from '../photos/store.ts';
import type { ShopContext } from '../shop/context.ts';
import type { Confidence } from '../stocktake/counts.ts';
import { COUNT_INSTRUCTIONS } from './prompts.ts';
import { LOOK_FOR_GUIDE, cleanCountAnswer, countQuestion, countSchema, listedProducts, parseCountImages, type CountedItem } from './reader.ts';
import { shelfCounterUrl } from './shelf.ts';

// The hover count. The counter hovers the phone over one product's stock, in a video, then takes
// close-ups of one item. Nothing here goes to Claude: the shop's own Mac does all of it, for free.
// Its reader (a free model) reads the close-ups and says in a few words what one piece looks like;
// SAM 3 then counts the pieces matching those words in every view kept from the video.

/** Close-ups one hover count may hold, after the views of the stock. */
export const MAX_HOVER_DETAILS = 6;
/** A hover is of one product. Should the reader name several, this many are counted by outlines. */
const MOST_OUTLINED = 3;
const NOTE_MAX = 300;

export type HoverItem = Omit<CountedItem, 'lookFor'> & {
  /** The words SAM 3 counted by and the view it found most in, for the app to show the outlines. */
  outlines?: { phrase: string; view: number };
};

export async function analyzeHover(deps: Deps, shop: ShopContext, request: Record<string, unknown>): Promise<{ items: HoverItem[]; photoNote: string }> {
  const location = oneOf(request.location, 'location', shop.locations.map((place) => place.name));
  const { images, views } = parseCountImages(request, MAX_HOVER_DETAILS);
  const [stock, details] = [images.slice(0, views), images.slice(views)];
  const [url, listed] = await Promise.all([shelfCounterUrl(deps, shop), listedProducts(deps, shop)]);

  // The reader sees one view, enough to tell what the product is, and every close-up.
  const answer = await deps.shelf.read(url, {
    instructions: COUNT_INSTRUCTIONS,
    // Said in the question as well as in the answer's form: the Mac's model is held to the form's shape
    // but, unlike Claude, is not shown what the form says about each field.
    question: `${countQuestion(location, listed, 1, details.length)}\n\nlookFor: ${LOOK_FOR_GUIDE} It is what a camera will be told to count in photo 1, so describe what one piece looks like there.`,
    images: [stock[0] as EncodedImage, ...details],
    views: 1,
    schema: countSchema(true),
    effort: 'high',
  });
  const { items, photoNote } = cleanCountAnswer(answer, listed.map((product) => product.code));

  const counted = await Promise.all(items.map(async ({ lookFor, ...item }, index): Promise<HoverItem> => {
    if (lookFor === '' || index >= MOST_OUTLINED) return unchecked(item, 'This is the reader\'s count from one view, not counted by outlines. Count by hand.');
    // Asked for together: the Mac counts one at a time, and this saves the waits between.
    const found = await Promise.all(stock.map((view) => deps.shelf.count(url, { image: view.data, phrase: lookFor, example: null })));
    const counts = found.map((view) => view.items.filter((piece) => piece.score >= view.threshold).length);
    return withOutlines(item, lookFor, counts);
  }));
  return { items: counted, photoNote };
}

type Item = Omit<CountedItem, 'lookFor'>;

const noted = (item: Item, note: string): string => `${note} ${item.note}`.trim().slice(0, NOTE_MAX);
const unchecked = (item: Item, note: string): HoverItem => ({ ...item, confidence: 'Low', note: noted(item, note) });

/** Puts SAM 3's count on the reader's item. `counts` is how many it found in each view. */
export function withOutlines(item: Item, phrase: string, counts: readonly number[]): HoverItem {
  // Seen from several sides, the view that shows the most is the one that hides the least.
  const most = Math.max(...counts);
  const outlines = { phrase, view: counts.indexOf(most) };
  if (most === 0) {
    return { ...unchecked(item, `The outlines found nothing called "${phrase}", so this is the reader's count from one view. Check it with Count with outlines.`), outlines };
  }
  // Outlines are single pieces. Closed bags, sacks and cartons stay as the reader saw them.
  if (item.fullCartons > 0) return { ...unchecked(item, `Full packs were seen, which outlines do not count (they found ${most} "${phrase}"). Check the numbers.`), outlines };
  const seen = counts.length === 1 ? 'in the one view' : `the most in one of ${counts.length} views (${counts.join(', ')})`;
  return { ...item, loosePieces: most, confidence: agreement(counts), note: noted(item, `Outlines counted ${most} "${phrase}", ${seen}.`), outlines };
}

/** How far to trust the count: two views that agree on the most are as good as it gets. */
function agreement(counts: readonly number[]): Confidence {
  const [most = 0, next] = [...counts].sort((a, b) => b - a);
  if (next === undefined) return 'Medium';
  if (next === most) return 'High';
  return most - next <= Math.max(1, Math.round(most * 0.1)) ? 'Medium' : 'Low';
}
