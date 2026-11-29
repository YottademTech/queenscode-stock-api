import { createHash, timingSafeEqual } from 'node:crypto';

/** Whether `given` is the secret. Digests are compared, so the time taken does not reveal how much matched. */
export function sameSecret(given: unknown, expected: string): boolean {
  const digest = (value: string) => createHash('sha256').update(value).digest();
  return typeof given === 'string' && timingSafeEqual(digest(given), digest(expected));
}
