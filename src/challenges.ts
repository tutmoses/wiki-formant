// challenges.ts – the single-use challenges a sign-in signs, kept in the app's
// `Challenge` table. A wallet's proof (rola.ts) and an account's passkey
// (passkey.ts) spend from the same one.

/** What `prisma.challenge` already is, narrowed to the two calls this makes. */
export interface ChallengeStore {
  create(args: { data: { challenge: string; expiresAt: Date } }): Promise<unknown>;
  deleteMany(args: {
    where: { challenge?: string; expiresAt: { lt: Date } | { gt: Date } };
  }): Promise<{ count: number }>;
}

/** Keep a challenge for `ttlSec`, sweeping the expired ones as it goes. */
export async function issueChallenge(store: ChallengeStore, challenge: string, ttlSec: number): Promise<Date> {
  const expiresAt = new Date(Date.now() + ttlSec * 1000);
  await store.deleteMany({ where: { expiresAt: { lt: new Date() } } });
  await store.create({ data: { challenge, expiresAt } });
  return expiresAt;
}

/**
 * True once for a live challenge. One conditional delete, so two requests
 * racing with one signature cannot both pass. Anything but a string is a
 * filter, not a challenge: an absent one matches every row, so one bad request
 * would spend every pending sign-in's.
 */
export const spendChallenge = async (store: ChallengeStore, challenge: unknown): Promise<boolean> =>
  typeof challenge === 'string' && (await store.deleteMany({ where: { challenge, expiresAt: { gt: new Date() } } })).count === 1;
