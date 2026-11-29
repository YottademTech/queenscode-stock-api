import { sql } from 'drizzle-orm';
import type { Deps } from '../deps.ts';
import { isoDay } from '../lib/text.ts';
import type { ShopContext } from '../shop/context.ts';

// A tally of the images the shop's own computer vision has read, for the admin page.

/** Adds to today's figure, by the shop's clock. Never throws: the tally must not get in the way of a count. */
export async function recordVisionRead(deps: Deps, shop: ShopContext, images: number): Promise<void> {
  try {
    await deps.db.execute(sql`
      insert into vision_usage (shop_id, day, images) values (${shop.id}, ${isoDay(new Date(), shop.timeZone)}::date, ${images})
      on conflict (shop_id, day) do update set images = vision_usage.images + excluded.images
    `);
  } catch (error) {
    deps.log.error('The images read by computer vision could not be counted', error);
  }
}

export async function readVisionReads(deps: Deps, shop: ShopContext, today: string): Promise<{ imagesToday: number }> {
  const [row] = await deps.db.execute(sql`
    select images from vision_usage where shop_id = ${shop.id} and day = ${today}::date
  `) as unknown as { images: number }[];
  return { imagesToday: row?.images ?? 0 };
}
