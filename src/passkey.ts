// passkey.ts – passkeys, two ways: `createPasskeys` is the ceremony itself, for
// a site whose passkeys open accounts of its own, and `createPasskeyGate` the
// door to a site's own admin pages: a passkey, and nothing else.
//
// Both ask the device for a biometric or PIN every time, and save a passkey the
// device can offer unasked, so signing in needs no name. A challenge is spent
// the moment a response quotes it, and only by the ceremony it was issued for.
// One store that does not answer is a 503, never a refused passkey.
//
// The gate has no account, no password, no email. Whoever holds a passkey saved
// for the site is in. Every passkey, the first among them, is saved from an
// invite link, which the `passkey-invite` bin prints from a machine holding the
// database URL, so a stranger who reaches a fresh deployment first gets nothing.
//
// A passkey is bound to the host it was saved on. One saved on localhost does
// not open the deployed site, and one saved on the site does not open localhost.
//
// Like analytics, the package owns the SQL and the app owns the connection. The
// two tables are Prisma models shipped in `prisma/passkey.prisma`, which the
// `prisma-models` bin copies into the app's schema folder.
//
// Every token is stored as its hash, so a read of the table opens nothing. An
// invite is spent the moment a passkey is saved with it. A session names the
// passkey that signed in, and lives only as long as that passkey's row: deleting
// a passkey signs out everyone who signed in with it.

import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';

import { PASSKEY_COOKIE, type Sql } from './analytics.js';
import { issueChallenge, spendChallenge, type ChallengeStore } from './challenges.js';
import { handleRoute, HttpError, SIGN_IN_UNAVAILABLE } from './http.js';
import { rateLimitedResponse, sharedLimitClient } from './rate-limit.js';

export type { AuthenticationResponseJSON, RegistrationResponseJSON, Sql };

// ---- the ceremony ---------------------------------------------------------------

/** What a challenge was issued for: one issued to save a passkey cannot sign in. */
export type Ceremony = 'registration' | 'authentication';

/** Where a ceremony's challenges wait. `spend` answers true once for a live one. */
export interface PasskeyChallenges {
  issue(ceremony: Ceremony, challenge: string): Promise<unknown>;
  spend(ceremony: Ceremony, challenge: string): Promise<boolean>;
}

/** Challenges kept in the app's `Challenge` table, each under its ceremony's name, so a wallet's proof can never spend one. */
export const tableChallenges = (store: ChallengeStore, ttlSec = 300): PasskeyChallenges => ({
  issue: (ceremony, challenge) => issueChallenge(store, `passkey:${ceremony}:${challenge}`, ttlSec),
  spend: (ceremony, challenge) => spendChallenge(store, `passkey:${ceremony}:${challenge}`),
});

/** The host a passkey is bound to, and the page origin the browser signs. */
export interface RelyingParty {
  rpID: string;
  origin: string;
}

/** A passkey as a site keeps it. */
export interface StoredPasskey {
  id: string;
  publicKey: Uint8Array<ArrayBuffer>;
  counter: number;
  transports: string[];
}

type Held = NonNullable<Parameters<typeof generateRegistrationOptions>[0]['excludeCredentials']>[number];
type Transports = NonNullable<Held['transports']>;

/** Saving a passkey and signing in with one. Whose it is, and what it opens, are the caller's. */
export function createPasskeys({ rpName, challenges }: { rpName: string; challenges: PasskeyChallenges }) {
  /**
   * The verifier's answer, or null for a response that does not verify. The
   * verifier swallows whatever spending the challenge throws, so a store that
   * does not answer is noted here and thrown as the outage it is.
   */
  async function verified<R extends { verified: boolean }>(ceremony: Ceremony, verify: (expectedChallenge: (challenge: string) => Promise<boolean>) => Promise<R>) {
    let storeDown = false;
    const result = await verify(challenge =>
      challenges.spend(ceremony, challenge).catch(err => {
        storeDown = true;
        throw err;
      }),
    ).catch(() => null);
    if (storeDown) throw new HttpError(503, SIGN_IN_UNAVAILABLE, { retryAfterSec: 30 });
    return result?.verified ? result : null;
  }

  return {
    /** What the browser needs to make a passkey called `userName`. It refuses to save a second on a device that holds one of `held`. */
    async registrationOptions({ rpID }: RelyingParty, userName: string, held: readonly Pick<StoredPasskey, 'id' | 'transports'>[] = []) {
      const options = await generateRegistrationOptions({
        rpName,
        rpID,
        userName,
        userDisplayName: userName,
        attestationType: 'none',
        excludeCredentials: held.map(k => ({ id: k.id, transports: k.transports as Transports })),
        authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      });
      await challenges.issue('registration', options.challenge);
      return options;
    },

    /** The passkey the browser made, to keep, or null when the response does not verify. */
    async register({ rpID, origin }: RelyingParty, response: RegistrationResponseJSON): Promise<StoredPasskey | null> {
      const result = await verified('registration', expectedChallenge =>
        verifyRegistrationResponse({ response, expectedChallenge, expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true }),
      );
      if (!result?.registrationInfo) return null;
      const { id, publicKey, counter, transports = [] } = result.registrationInfo.credential;
      return { id, publicKey, counter, transports };
    },

    /** What the browser needs to sign in with whichever passkey the device offers. */
    async authenticationOptions({ rpID }: RelyingParty) {
      const options = await generateAuthenticationOptions({ rpID, userVerification: 'required' });
      await challenges.issue('authentication', options.challenge);
      return options;
    },

    /** The counter to keep for the passkey that answered, or null when its response does not verify. */
    async authenticate({ rpID, origin }: RelyingParty, response: AuthenticationResponseJSON, passkey: StoredPasskey): Promise<number | null> {
      const result = await verified('authentication', expectedChallenge =>
        verifyAuthenticationResponse({
          response,
          expectedChallenge,
          expectedOrigin: origin,
          expectedRPID: rpID,
          credential: { id: passkey.id, publicKey: new Uint8Array(passkey.publicKey), counter: passkey.counter, transports: passkey.transports as Transports },
          requireUserVerification: true,
        }),
      );
      return result && result.authenticationInfo.newCounter;
    },
  };
}

// ---- the gate -------------------------------------------------------------------

type Kind = 'session' | 'invite' | Ceremony;

const DAY = 86_400_000;
const CHALLENGE_MS = 300_000;

const b64url = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');
const token = () => b64url(crypto.getRandomValues(new Uint8Array(32)));
const hash = async (value: string) =>
  b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))));

/** Store a token's hash; the token is returned and kept nowhere else. */
async function issue(sql: Sql, kind: Kind, ms: number, value = token(), passkeyId: string | null = null) {
  await sql(`DELETE FROM "PasskeyToken" WHERE "expiresAt" < now()`);
  await sql(
    `INSERT INTO "PasskeyToken" (hash, kind, "expiresAt", "passkeyId") VALUES ($1, $2, now() + make_interval(secs => $3::int), $4)`,
    await hash(value),
    kind,
    Math.round(ms / 1000),
    passkeyId,
  );
  return value;
}

/** True once for a live token of this kind; it is gone either way. */
async function spend(sql: Sql, kind: Kind, value: string) {
  const rows = (await sql(
    `DELETE FROM "PasskeyToken" WHERE hash = $1 AND kind = $2 RETURNING "expiresAt" > now() AS live`,
    await hash(value),
    kind,
  )) as { live: boolean }[];
  return rows[0]?.live === true;
}

async function live(sql: Sql, kind: Kind, value: string) {
  const rows = (await sql(
    `SELECT 1 FROM "PasskeyToken" WHERE hash = $1 AND kind = $2 AND "expiresAt" > now()`,
    await hash(value),
    kind,
  )) as unknown[];
  return rows.length > 0;
}

export interface PasskeyGateOptions {
  sql: Sql;
  /** The name the browser shows when it offers to save the passkey. */
  rpName: string;
  /** Default `PASSKEY_COOKIE`, whose holder's visits the analytics leave out. */
  cookie?: string;
}

export interface PasskeyGate {
  /** The session cookie's name, for the app to read it with. */
  cookie: string;
  /** Whether a session cookie's value is a live session whose passkey is still saved. */
  signedIn(session: string | undefined): Promise<boolean>;
  /** `signedIn` for a request's own cookie: the check a write route makes. */
  allows(request: Request): Promise<boolean>;
  /** A single-use invite token, good for `days`. The bin turns it into a link. */
  invite(days?: number): Promise<string>;
  /**
   * The whole sign-in route: `export const POST = gate.route`. The body is
   * `{ invite?, response? }`: without `response` it answers with the options
   * for the browser's prompt, with one it verifies it and sets the cookie. An
   * invite turns the prompt into saving one.
   */
  route(request: Request): Promise<Response>;
  /** The sign-out route: `export const DELETE = gate.signOut`. Ends the session and clears the cookie. */
  signOut(request: Request): Promise<Response>;
}

/** How long a sign-in lasts. */
const SESSION_DAYS = 90;

/** Any request that fails is told only that it failed. */
const refuse = (status: number, error: string) => Response.json({ error }, { status });

export function createPasskeyGate({ sql, rpName, cookie = PASSKEY_COOKIE }: PasskeyGateOptions): PasskeyGate {
  const passkeys = createPasskeys({
    rpName,
    challenges: { issue: (ceremony, challenge) => issue(sql, ceremony, CHALLENGE_MS, challenge), spend: (ceremony, challenge) => spend(sql, ceremony, challenge) },
  });

  const setCookie = (value: string, maxAge: number, secure: boolean) => {
    const attrs = [`${cookie}=${value}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAge}`];
    if (secure) attrs.push('Secure');
    return new Response(null, { status: 204, headers: { 'set-cookie': attrs.join('; ') } });
  };

  async function session(passkeyId: string, secure: boolean) {
    const value = await issue(sql, 'session', SESSION_DAYS * DAY, undefined, passkeyId);
    return setCookie(value, SESSION_DAYS * 86_400, secure);
  }

  const cookieOf = (request: Request) =>
    request.headers
      .get('cookie')
      ?.split(/;\s*/)
      .find(c => c.startsWith(`${cookie}=`))
      ?.slice(cookie.length + 1);

  const gate: PasskeyGate = {
    cookie,
    allows: request => gate.signedIn(cookieOf(request)),
    signedIn: async value =>
      !!value &&
      ((await sql(
        `SELECT 1 FROM "PasskeyToken" t JOIN "Passkey" p ON p.id = t."passkeyId"
         WHERE t.hash = $1 AND t.kind = 'session' AND t."expiresAt" > now()`,
        await hash(value),
      )) as unknown[]).length > 0,
    invite: (days = 1) => issue(sql, 'invite', days * DAY),

    async signOut(request) {
      const value = cookieOf(request);
      if (value) await spend(sql, 'session', value);
      return setCookie('', 0, new URL(request.url).protocol === 'https:');
    },

    route: request =>
      handleRoute(async () => {
        const limited = await sharedLimitClient(sql, 'passkey', request.headers, { capacity: 10, refillPerSec: 0.2 });
        if (!limited.ok) return rateLimitedResponse(limited.retryAfterSec);

        // The browser writes the page's origin into what it signs, and binds the
        // passkey to the host, so the request's own origin is the one to expect.
        const { origin, hostname: rpID, protocol } = new URL(request.url);
        const site = { rpID, origin };
        const body = (await request.json().catch(() => null)) as {
          invite?: unknown;
          response?: RegistrationResponseJSON & AuthenticationResponseJSON;
        } | null;
        const invite = typeof body?.invite === 'string' ? body.invite : undefined;
        const response = body?.response;

        if (!response) {
          if (!invite) return Response.json(await passkeys.authenticationOptions(site));
          if (!(await live(sql, 'invite', invite))) return refuse(403, 'This invite has expired.');
          return Response.json(await passkeys.registrationOptions(site, rpName));
        }

        if (invite) {
          const made = await passkeys.register(site, response);
          if (!made) return refuse(400, 'That passkey could not be saved.');
          // Spent after the check, so a failed prompt leaves the invite to try again.
          if (!(await spend(sql, 'invite', invite))) return refuse(403, 'This invite has expired.');
          await sql(
            `INSERT INTO "Passkey" (id, "publicKey", counter, transports) VALUES ($1, $2, $3, $4::text[])`,
            made.id,
            b64url(made.publicKey),
            made.counter,
            made.transports,
          );
          return session(made.id, protocol === 'https:');
        }

        const [row] = (await sql(
          `SELECT id, "publicKey", counter, transports FROM "Passkey" WHERE id = $1`,
          String(response.id),
        )) as { id: string; publicKey: string; counter: number; transports: string[] }[];
        if (!row) return refuse(403, 'This passkey is not one this site knows.');
        const counter = await passkeys.authenticate(site, response, { ...row, publicKey: new Uint8Array(Buffer.from(row.publicKey, 'base64url')) });
        if (counter === null) return refuse(403, 'Sign-in failed.');
        await sql(`UPDATE "Passkey" SET counter = $2 WHERE id = $1`, row.id, counter);
        return session(row.id, protocol === 'https:');
      }, 'Passkey sign-in failed'),
  };
  return gate;
}
