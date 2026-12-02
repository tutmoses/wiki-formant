// save.ts – where an editor's save stands, and the one rule that moves it.
//
// Each wiki editor kept its own union for this and its own reading of the
// answer, and they drifted: one reloaded on a 409 that named no reason, one
// let a failure outlast the next edit, one cleared a busy flag only on
// success. Here the phases are one union, every move between them is one pure
// function, and a 409 is read from the reason its body names (`conflictOf`),
// never from the client's state or the message's words.
//
// No imports and no 'use client': an editor, a server action and an MCP write
// tool all read the same answer the same way.

/**
 * Why a save was refused, carried in the 409 body as `conflict`. `stale` and
 * `deleted` mean reload: the page moved on, so saving again cannot succeed.
 * `taken` means pick another slug, which reloading does not fix. A client that
 * guessed this from its own state filed a rename of a stale page as a slug
 * clash and kept offering Save for a 409 every retry would meet again.
 */
export type ConflictReason = 'stale' | 'deleted' | 'taken';
const CONFLICT_REASONS: readonly ConflictReason[] = ['stale', 'deleted', 'taken'];

/** A conflict only a reload answers. */
export type ReloadReason = Extract<ConflictReason, 'stale' | 'deleted'>;

/**
 * The reason a refused save names: a 409 whose body (or `HttpError.extra`)
 * carries one of the store's `ConflictReason`s, else null. Read from the
 * answer, never from the client's own state or the message's words.
 */
export const conflictOf = (status: number, body: { conflict?: unknown } | null | undefined): ConflictReason | null =>
  status === 409 ? CONFLICT_REASONS.find(r => r === body?.conflict) ?? null : null;

/**
 * A refused save only a reload answers: `stale` or `deleted`. A `taken` slug is
 * fixed in place, and anything else is no conflict at all. An editor stops
 * autosave and says reload on this; an MCP write tool tells the agent to read
 * the page again. Safe in a browser bundle: it reads a status and a body.
 */
export const mustReload = (status: number, body: { conflict?: unknown } | null | undefined): boolean => {
  const reason = conflictOf(status, body);
  return reason === 'stale' || reason === 'deleted';
};

/** An app's own phase beside the save's (`{ kind: 'deleting' }`). Its `kind` must not be one of `SaveKind`. */
export type SaveExtra = { kind: string };

/**
 * Where a save stands. `X` is the app's own phases, such as a delete or a
 * restore that holds the form; the transitions carry them through untouched
 * until a save starts or the app leaves them.
 *
 *   idle:     nothing in flight and nothing to report.
 *   saving:   `attempt` is in flight; only its answer may move the phase on.
 *   saved:    the latest save landed, `at` (ms since the epoch).
 *   failed:   the latest save did not land. `retryable` is an outage (nothing
 *             arrived, a 5xx, a 408 or 429), where sending the same again may
 *             land; otherwise the answer refused it (`status`), and only a
 *             change will. A `taken` slug is a refusal: fixed in place.
 *   conflict: the page moved on (`stale`) or went (`deleted`) since the
 *             editor read it. No save can land; it outlasts every edit and
 *             save until the app resets it, after a reload or a restore.
 */
export type SavePhase<X extends SaveExtra = never> =
  | { kind: 'idle' }
  | { kind: 'saving'; attempt: number }
  | { kind: 'saved'; at: number }
  | { kind: 'failed'; error: string; retryable: boolean; status: number | null }
  | { kind: 'conflict'; reason: ReloadReason; error: string }
  | X;

export type SaveKind = SavePhase['kind'];

/**
 * What happens to a save. `attempt` is the caller's id for one save, new for
 * each (a counter in a ref); an answer for any attempt but the one in flight
 * is dropped, so a late answer never lands over a newer save or into a reset
 * editor. `error` is the app's own words for a failure, in place of the
 * body's `error` and the defaults here.
 *
 *   edit:          the draft changed. A failure goes; anything else stays.
 *   save-start:    `attempt` is sent. Ignored while in conflict.
 *   answer:        the server answered `attempt` with `status` and its JSON
 *                  `body` (null when it had none). `at` defaults to now.
 *   network-error: `attempt` got no answer: the request failed or threw.
 *   reset:         back to idle, whatever the phase: after a reload, a
 *                  restore, or the app leaving its own phase.
 */
export type SaveEvent =
  | { type: 'edit' }
  | { type: 'save-start'; attempt: number }
  | { type: 'answer'; attempt: number; status: number; body: unknown; error?: string; at?: number }
  | { type: 'network-error'; attempt: number; error?: string }
  | { type: 'reset' };

const CORE: ReadonlySet<string> = new Set<SaveKind>(['idle', 'saving', 'saved', 'failed', 'conflict']);

/** Whether a phase is the save's own, rather than one of the app's. */
export const isSavePhase = <X extends SaveExtra>(phase: SavePhase<X>): phase is Exclude<SavePhase<X>, X> => CORE.has(phase.kind);

/**
 * Whether Save may start from here: idle, saved or failed. Not while a save is
 * in flight, not in a conflict, and not in an app's own phase.
 */
export const canStartSave = <X extends SaveExtra>(phase: SavePhase<X>): boolean =>
  phase.kind === 'idle' || phase.kind === 'saved' || phase.kind === 'failed';

const said = (body: unknown): string | null => {
  const error = (body as { error?: unknown } | null)?.error;
  return typeof error === 'string' && error.trim() ? error : null;
};

/** The words for a failure no one else put into words. */
function failureWords(status: number | null, reason: ConflictReason | null = null): string {
  if (status === null) return 'The save did not reach the server. Your edit is still here: try again.';
  if (status === 401) return 'Your session has ended. Sign in again, then save: nothing here is lost.';
  if (status === 403) return 'This account may not make that change.';
  if (status === 404) return 'There is no page at that address.';
  if (reason === 'taken') return 'Another page already has that address. Pick another.';
  if (status === 429) return 'Too many saves at once. Try again in a moment.';
  if (status >= 500 || status === 408) return 'The save did not go through. Try again in a moment.';
  return `The save was refused (${status}).`;
}

const CONFLICT_WORDS: Record<ReloadReason, string> = {
  stale: 'This page changed since it was opened, so the edit was not saved. Reload it and apply the edit again.',
  deleted: 'This page was deleted since it was opened, so the edit was not saved.',
};

/**
 * The one rule behind every save state: the phase after `event`. Pure, so a
 * reducer, a `setState` updater and a test all run it alike.
 */
export function savePhaseAfter<X extends SaveExtra = never>(phase: SavePhase<X>, event: SaveEvent): SavePhase<X> {
  switch (event.type) {
    case 'reset':
      return { kind: 'idle' };
    case 'edit':
      return phase.kind === 'failed' ? { kind: 'idle' } : phase;
    case 'save-start':
      return phase.kind === 'conflict' ? phase : { kind: 'saving', attempt: event.attempt };
    case 'answer':
    case 'network-error': {
      if (phase.kind !== 'saving' || (phase as { attempt: number }).attempt !== event.attempt) return phase;
      if (event.type === 'network-error') {
        return { kind: 'failed', error: event.error ?? failureWords(null), retryable: true, status: null };
      }
      const { status, body } = event;
      if (status >= 200 && status < 300) return { kind: 'saved', at: event.at ?? Date.now() };
      const reason = conflictOf(status, body as { conflict?: unknown } | null);
      if (reason === 'stale' || reason === 'deleted') {
        return { kind: 'conflict', reason, error: event.error ?? said(body) ?? CONFLICT_WORDS[reason] };
      }
      // A 503 says why; any other 5xx names only its handler, so its words are not the reader's.
      const own = status >= 500 && status !== 503 ? null : said(body);
      const retryable = status >= 500 || status === 408 || status === 429;
      return { kind: 'failed', error: event.error ?? own ?? failureWords(status, reason), retryable, status };
    }
    default:
      return event satisfies never;
  }
}

/**
 * A server action's result, as a write that cannot answer with a status puts
 * it: `{ ok: true }`, or `{ ok: false, error }` with the `status` an HTTP
 * route would have answered and the store's `conflict` where it named one.
 */
export type ActionAnswer = { ok: true } | { ok: false; error: string; status?: number; conflict?: ConflictReason };

/**
 * A server action's result as an `answer` event's `status` and `body`. A
 * refusal with no status is a 409 when it names a conflict, else a 400: the
 * action answered, so it is never read as an outage.
 */
export const answerOf = (result: ActionAnswer): { status: number; body: ActionAnswer } => ({
  status: result.ok ? 200 : result.status ?? (result.conflict ? 409 : 400),
  body: result,
});

type ExtraWords<X extends SaveExtra> = [X] extends [never] ? [] : [extra: (phase: X) => string];

/**
 * The status line for a phase: "Saving…", "Saved", the failure's words, or
 * whether the draft holds unsaved changes. An app with phases of its own
 * passes their words as `extra`, which the types require.
 */
export function describeSavePhase<X extends SaveExtra = never>(phase: SavePhase<X>, dirty: boolean, ...[extra]: ExtraWords<X>): string {
  if (!isSavePhase(phase)) return (extra as (phase: X) => string)(phase as X);
  const core = phase as SavePhase;
  switch (core.kind) {
    case 'saving':
      return 'Saving…';
    case 'failed':
    case 'conflict':
      return core.error;
    case 'saved':
      return dirty ? 'Unsaved changes' : 'Saved';
    case 'idle':
      return dirty ? 'Unsaved changes' : 'No changes';
    default:
      return core satisfies never;
  }
}
