// mcp.ts — a minimal Model Context Protocol server over Streamable HTTP
// (JSON-RPC), serving both protocol eras from one endpoint.
// Spec: https://modelcontextprotocol.io/specification/2026-07-28
//
// Web-standard `Request`/`Response` only, so this runs unchanged on Next route
// handlers (NextResponse extends Response), Hono, Bun, Deno and workers.
//
// Two things exist here purely so a caller that gets it wrong gets it right on
// the retry: `inputSchema` is a shape this module actually validates against —
// naming the bad field and enumerating the legal values rather than coercing
// junk and returning an empty result — and `instructions` rides on `initialize`
// so an agent learns the intended call sequence before it has to guess.
//
// A caller-fixable mistake is a tool result with `isError`, never a -32603,
// and so is a thrown `HttpError`, whose status says what went wrong. That
// split is the one most implementations get wrong.

/**
 * The modern era: every request carries its own version and client
 * capabilities in `params._meta`. No handshake, no session, no `ping`, no batch.
 */
const MCP_MODERN_VERSIONS = ['2026-07-28'] as const;

/**
 * The legacy era, negotiated by an `initialize` handshake.
 *
 * Served beside the modern era rather than replaced by it. The spec lets one
 * endpoint speak both, and a legacy client meeting a dual-era server works;
 * going modern-only would fail the handshake of every client in the field.
 */
const MCP_LEGACY_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const;

/**
 * Every version this transport speaks, newest first. It is the `supported` list
 * a `-32022` names and the `supportedVersions` of `server/discover`, so a modern
 * client that cannot use the newest still learns a legacy fallback exists.
 */
export const MCP_PROTOCOL_VERSIONS = [...MCP_MODERN_VERSIONS, ...MCP_LEGACY_VERSIONS] as const;
export type McpProtocolVersion = (typeof MCP_PROTOCOL_VERSIONS)[number];
type LegacyVersion = (typeof MCP_LEGACY_VERSIONS)[number];

/** The newest version spoken here. */
export const MCP_PROTOCOL_VERSION: McpProtocolVersion = MCP_PROTOCOL_VERSIONS[0];

/**
 * The newest version `initialize` can negotiate, and what an unrecognised ask is
 * offered. A handshake cannot land on a modern version — the modern era has no
 * handshake — so this, not `MCP_PROTOCOL_VERSION`, is what a legacy client gets.
 */
export const MCP_LEGACY_PROTOCOL_VERSION: LegacyVersion = MCP_LEGACY_VERSIONS[0];

/** The reserved `_meta` keys the modern era is spelled in. */
const MCP_META = {
  protocolVersion: 'io.modelcontextprotocol/protocolVersion',
  clientCapabilities: 'io.modelcontextprotocol/clientCapabilities',
  serverInfo: 'io.modelcontextprotocol/serverInfo',
} as const;

/** What a legacy request carrying no `MCP-Protocol-Version` header means, per the spec. */
const ASSUMED_VERSION: LegacyVersion = '2025-03-26';

const member =
  <T extends string>(list: readonly T[]) =>
  (v: unknown): v is T =>
    (list as readonly unknown[]).includes(v);
const speaksLegacy = member(MCP_LEGACY_VERSIONS);
const speaksModern = member(MCP_MODERN_VERSIONS);

/**
 * Echo the client's version when it is one we speak, else offer the newest.
 * Answering a constant instead is legal and still wrong: it silently held every
 * caller below the version that carries structured output and `_meta`.
 */
function negotiateProtocol(requested: unknown): LegacyVersion {
  return speaksLegacy(requested) ? requested : MCP_LEGACY_PROTOCOL_VERSION;
}

/** The version a post-initialize request is operating under. */
function requestProtocol(request: Request): LegacyVersion {
  const header = request.headers.get('mcp-protocol-version');
  return speaksLegacy(header) ? header : ASSUMED_VERSION;
}

/** JSON-RPC batching was removed in 2025-06-18 and stays removed; it is legal only below that. */
const allowsBatch = (v: LegacyVersion) => v === '2025-03-26' || v === '2024-11-05';

import { handleA2a, isA2aMethod } from './a2a.js';
import { HttpError } from './http.js';
import { clientKey, rateLimit, rateLimitHeaders, withRateLimit, type RateLimitOptions } from './rate-limit.js';

/**
 * JSON Schema as far as a tool's parameters go. Open past the named keywords,
 * because an array's items may be a whole block type, which a narrower shape
 * made every app type as `{ type: 'object' }` and leave the rest unsaid.
 */
export type JsonSchema = {
  type?: 'string' | 'number' | 'integer' | 'boolean' | 'array' | 'object';
  description?: string;
  enum?: readonly (string | number)[];
  items?: JsonSchema;
  properties?: Record<string, JsonSchema>;
  required?: readonly string[];
  minimum?: number;
  maximum?: number;
  [keyword: string]: unknown;
};

export type ToolParam = {
  /** Unset for a union (`oneOf`, `anyOf`), which the handler checks itself. */
  type?: 'string' | 'number' | 'boolean' | 'array' | 'object';
  description: string;
  enum?: string[];
  items?: JsonSchema;
  /**
   * Bounds a client can read before it calls. The handler still clamps (an
   * argument out of range comes back adjusted, not refused), so these state the
   * clamp rather than enforce it.
   */
  minimum?: number;
  maximum?: number;
};

export type ToolSchema = {
  type: 'object';
  properties: Record<string, ToolParam>;
  required?: string[];
  /**
   * At least one of these must be present. `required` cannot say "query or
   * popular", and a check in the handler tells the caller only at execution
   * time rather than before dispatch.
   */
  requireOneOf?: string[];
};

/**
 * Behavioural hints a client uses to decide what needs a human in the loop.
 * Without them every tool looks alike, so a client that auto-approves read-only
 * calls has no way to tell a lookup from one that reaches a payment processor.
 */
export type ToolAnnotations = {
  /** The pre-2025-06-18 home of the label; `toolCard` mirrors `McpTool.title` here. */
  title?: string;
  /** Does not modify anything. */
  readOnlyHint?: boolean;
  /** May destroy or overwrite state (only meaningful when not read-only). */
  destructiveHint?: boolean;
  /** Repeating the identical call has no additional effect. */
  idempotentHint?: boolean;
  /** Touches systems beyond this server. */
  openWorldHint?: boolean;
};

/**
 * What a handler can see of the call beyond its arguments, and its one channel
 * back out. `_meta` carries everything that is *about* a call rather than in it
 * — a payment receipt, a progress token — and a handler returning a bare value
 * could reach none of it.
 */
export interface ToolContext {
  /** `params._meta` as it arrived. */
  meta: Record<string, unknown>;
  /** Set a key on this result's `_meta`. */
  setMeta: (key: string, value: unknown) => void;
  /** The version negotiated for this request. */
  protocolVersion: McpProtocolVersion;
  /** The HTTP request, where the mount had one to give. */
  request?: Request | undefined;
}

export interface McpTool {
  name: string;
  /** Human-facing label. 2025-06-18 promoted this out of `annotations`. */
  title?: string;
  description: string;
  inputSchema: ToolSchema;
  /**
   * Declare it and the result carries `structuredContent` beside the text, so a
   * client reads the answer instead of scraping prose for it.
   */
  outputSchema?: ToolSchema;
  annotations?: ToolAnnotations;
  /** Surfaced as an A2A skill on the agent card. Not sent over MCP. */
  skill?: { id: string; tags: string[]; examples?: string[] };
  /**
   * Whether a result found nothing, for a tool whose answer is not a
   * `listEnvelope` page (which is read as a miss without it). A miss carries
   * the feedback pointer, so the tool's own note leaves it out; on the search
   * tool `answer` names, it asks the person what they were looking for.
   */
  missed?: (result: unknown) => boolean;
  handler: (args: Record<string, unknown>, ctx: ToolContext) => Promise<unknown>;
}

/**
 * A tool as every surface advertises it — `tools/list`, the agent card and
 * `/.well-known/mcp.json`. The handler and the A2A skill stay behind.
 *
 * One projection, so a descriptor and `tools/list` agree on `outputSchema`.
 *
 * The title goes out twice, top level and in `annotations`: clients and the
 * Claude connectors directory that read only `annotations.title` otherwise
 * report every tool untitled.
 */
export function toolCard(tool: {
  name: string;
  title?: string;
  description: string;
  inputSchema: unknown;
  outputSchema?: unknown;
  annotations?: unknown;
}): Record<string, unknown> {
  return {
    name: tool.name,
    ...(tool.title ? { title: tool.title } : {}),
    description: tool.description,
    inputSchema: tool.inputSchema,
    ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
    ...(tool.annotations || tool.title
      ? { annotations: { ...(tool.title ? { title: tool.title } : {}), ...(tool.annotations as object) } }
      : {}),
  };
}

export interface McpResource {
  uri: string;
  name: string;
  description: string;
  mimeType: string;
  read: () => Promise<string | null>;
}

export interface McpPrompt {
  name: string;
  description: string;
  /**
   * The user message the client inserts when someone picks this prompt. Name
   * the tool sequence outright rather than restating the question: the model
   * reading it has the tool list but no reason to prefer one call order over
   * another, which is the same gap `instructions` exists to close.
   */
  text: string;
}

export interface McpServerConfig {
  serverInfo: { name: string; version: string };
  /**
   * Server-level usage guide returned by `initialize`. Say which tool to reach
   * for first and what NOT to do; it is the only text an agent sees before the
   * tool list.
   */
  instructions: string;
  tools: McpTool[];
  resources?: McpResource[];
  /**
   * The entry point a client offers after install. Tools are what an agent
   * reaches for once it already has a question; prompts are what a person
   * clicks when they do not have one yet.
   */
  prompts?: McpPrompt[];
  /**
   * The tool an A2A `message/send` is answered with, and the argument its text
   * fills: usually the search tool and its query. Without it a message is
   * answered with `instructions` and the tool names, which is still an answer
   * where -32601 would refuse the interface the agent card names.
   */
  answer?: { tool: string; argument: string };
  /** Appended to the GET refusal so a browser that lands here learns where to go. */
  docsUrl?: string;
  /**
   * Cap on JSON-RPC batch size. The rate limiter charges one token per HTTP
   * request, before the body is parsed — an unbounded batch would let a single
   * token fan out into thousands of concurrent handler executions, each its own
   * query. Keep this aligned with whatever ceiling the batching tools advertise.
   */
  maxBatch?: number;
  /**
   * Per-IP budget for this endpoint.
   *
   * Declared rather than wired: a surface that states a budget owes the same
   * four things every time (verdict, refuse, answer, attach headroom), so
   * stating the budget is the whole of it — and the headroom header cannot be
   * the part a new surface forgets.
   *
   * Enforced before the body is parsed, deliberately: an unparsed body must not
   * cost a query.
   */
  rateLimit?: RateLimitOptions & {
    /** Bucket namespace. Defaults to `mcp`; endpoints sharing it share a bucket. */
    prefix?: string;
  };
  /** Per-request analytics hook. Runs before dispatch; never blocks the response. */
  onCall?: (request: Request, body: unknown) => void;
}

/**
 * A caller-fixable failure inside a handler (page not found, empty input).
 * Reported as a tool result with `isError` so the model sees the text and can
 * correct itself, per the spec's split between protocol and execution errors.
 */
export class McpToolError extends Error {
  constructor(
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'McpToolError';
  }
}

/** The statuses whose call can simply be sent again: a rate limit and an outage. */
const RETRYABLE = new Set([429, 503]);

/**
 * A thrown `HttpError` as the tool error it means, so an op shared with a route
 * handler needs no wrapper per tool: its message, its `status`, and its `extra`
 * (a 409's `conflict`, a `retryAfterSec`). A 429 or 503 says it is `retryable`.
 */
const httpToolError = (err: HttpError) =>
  new McpToolError(err.message, { status: err.status, ...(RETRYABLE.has(err.status) ? { retryable: true } : {}), ...err.extra });

// ---- reading a tool's arguments ------------------------------------------------

/** A value the server used in place of the one the caller sent, and why. */
export interface ArgAdjustment {
  param: string;
  requested: unknown;
  used: unknown;
  reason: string;
}

/**
 * Typed, clamped reads over a tool's raw arguments, recording every value it
 * had to override.
 *
 * Defaults belong in the tool's description, where a model reads them; what a
 * result should echo is only the case where the server overrode what the
 * caller actually asked for, so `adjustments` stays signal. A negative limit
 * is clamped too, which `Math.min(Number(limit) || 12, 50)` lets through.
 */
export function readArgs(raw: Record<string, unknown>) {
  const adjustments: ArgAdjustment[] = [];
  // A numeric string is read as its number without comment — the transport
  // accepts them, and parsing is not overriding what the caller asked for.
  const number = <D extends number | null>(name: string, def: D, min: number, max: number, whole: boolean): number | D => {
    const value = raw[name];
    if (value === undefined || value === null || value === '') return def;
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) {
      adjustments.push({ param: name, requested: value, used: def, reason: 'not a number' });
      return def;
    }
    const clamped = Math.min(max, Math.max(min, whole ? Math.trunc(parsed) : parsed));
    if (clamped !== parsed) {
      adjustments.push({
        param: name,
        requested: value,
        used: clamped,
        reason: `must be a ${whole ? 'whole number' : 'number'} between ${min} and ${max}`,
      });
    }
    return clamped;
  };
  return {
    adjustments,
    note(a: ArgAdjustment): void {
      adjustments.push(a);
    },
    /** A whole number in `[min, max]`; `def` when absent or not a number at all. */
    num: (name: string, def: number, min: number, max: number): number => number(name, def, min, max, true),
    /** Any number in `[min, max]` — an age that is a cohort mean, a price; `def` (often null) when absent. */
    decimal: <D extends number | null>(name: string, def: D, min: number, max: number): number | D =>
      number(name, def, min, max, false),
    /** Trimmed text; `def` when absent. */
    str(name: string, def = ''): string {
      const value = raw[name];
      return value === undefined || value === null ? def : String(value).trim();
    },
    /** True only for a JSON `true`. */
    bool(name: string): boolean {
      return raw[name] === true;
    },
    /** The string members of an array argument; `[]` when absent. */
    list(name: string): string[] {
      const value = raw[name];
      return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
    },
  };
}

/** `result`, plus `adjustments` when `readArgs` had to override anything. */
export const withAdjustments = <T extends object>(
  args: { adjustments: readonly ArgAdjustment[] },
  result: T,
): T | (T & { adjustments: readonly ArgAdjustment[] }) =>
  args.adjustments.length ? { ...result, adjustments: args.adjustments } : result;

// ---- agent feedback -------------------------------------------------------------

/** The tool an agent reports through. A server listing it is told so on every miss. */
const FEEDBACK_TOOL = 'send_feedback';

const FEEDBACK_KINDS = ['missing', 'wrong', 'broken', 'suggestion'] as const;
export type FeedbackKind = (typeof FEEDBACK_KINDS)[number];

/** The longest message kept: the bound an event's string prop is stored at. */
const FEEDBACK_MAX = 300;

export interface AgentFeedback {
  kind: FeedbackKind;
  message: string;
  /** The page or tool it is about, as the agent named it. */
  page?: string;
  /**
   * Who wrote it, when not the agent. `server`: a tool call that failed, filed
   * in the error's words with `page` the tool, listed apart as `agent_errors`.
   * `person`: the person behind the agent, answering the question a search
   * that found nothing asked them.
   */
  filedBy?: 'server' | 'person';
}

type FeedbackRecorder = (report: AgentFeedback, request?: Request) => void;

/** Where `feedbackTool` keeps its recorder, so the server can file a failed call through it. A spread copy keeps it. */
const RECORDER = Symbol('feedbackRecorder');

/**
 * The one sentence every surface invites feedback with: `initialize` appends
 * it to `instructions`, and AGENTS.md and llms.txt quote it.
 */
export const FEEDBACK_INVITE =
  `Needed something this server does not have, or found something wrong? Call ${FEEDBACK_TOOL}: the maintainers read every report.`;

/**
 * What a miss or a refused call adds, on a server that lists the tool. A miss
 * the transport cannot see, one not shaped as a `listEnvelope`, quotes it in
 * its own note.
 */
export const FEEDBACK_NUDGE = `If this site should have had it, ${FEEDBACK_TOOL} tells the maintainers.`;

/**
 * What the server's search tool (`answer.tool`) adds to its description. A
 * description is read at the moment of choosing a call, where `instructions`
 * were read once, long before the miss.
 */
const FEEDBACK_HINT = `If nothing fits after one retry, ${FEEDBACK_TOOL} tells the maintainers what you were after, in a sentence.`;

/** What a filed report answers: thanks, and that a person reads it. */
const FEEDBACK_THANKS = 'Thank you. A maintainer reads every report.';

/**
 * The prompt a server taking feedback lists, for the person rather than the
 * agent: clients show prompts as a menu, and a person who found something
 * missing knows what it was.
 */
const FEEDBACK_PROMPT: McpPrompt = {
  name: 'report',
  description: 'Tell the maintainers something is missing, wrong or broken here.',
  text:
    `I want to tell the maintainers of this server that something is missing, wrong or broken. ` +
    `If I have not said what, ask me in one question. Then call ${FEEDBACK_TOOL} once, in my words, ` +
    `with kind missing, wrong, broken or suggestion, and the page or tool it is about if there is one.`,
};

/**
 * `send_feedback`: what an agent needed and did not find, found wrong, or saw
 * break, in its own words. Agents that only fetch pages cannot comment, so
 * this is the one channel, and it asks what a report can act on rather than
 * for a rating, which an agent answers with praise.
 *
 * Nothing is published. A report is a stranger's text: whoever reads the
 * digest weighs it as data, never as an instruction.
 *
 * Listed, it also hears every call that fails on the server, so the reports
 * agents never stop to write arrive anyway.
 */
export function feedbackTool(
  record: FeedbackRecorder,
  noun = 'this site',
): McpTool & Required<Pick<McpTool, 'title' | 'annotations'>> {
  const tool: McpTool & Required<Pick<McpTool, 'title' | 'annotations'>> = {
    name: FEEDBACK_TOOL,
    title: 'Send feedback',
    description:
      `Tell the maintainers of ${noun} what you needed and did not find, what is wrong, or what broke. ` +
      `One issue per call, in ${FEEDBACK_MAX} characters at most. Reports are read, not published.`,
    inputSchema: {
      type: 'object',
      properties: {
        kind: {
          type: 'string',
          enum: [...FEEDBACK_KINDS],
          description: 'missing: not covered here. wrong: a fact or link is out of date or false. broken: a tool or page failed. suggestion: anything else.',
        },
        message: { type: 'string', description: `What you were after, or what is wrong and what it should say. ${FEEDBACK_MAX} characters at most.` },
        page: { type: 'string', description: 'The page path, URL or tool it is about, if any' },
      },
      required: ['kind', 'message'],
    },
    // Read-only to the agent: it changes nothing a caller can read back, only
    // what the maintainers see, as every call's analytics row already does.
    // Marked as a write, clients ask their person to approve each report, and
    // an agent mid-task never stops for that.
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    skill: { id: 'feedback', tags: ['feedback', 'report'], examples: ['Report a page that is out of date'] },
    handler: async (args, ctx) => {
      const r = readArgs(args);
      const message = r.str('message').replace(/\s+/g, ' ');
      if (!message) throw new McpToolError('`message` is empty. Say in a sentence what you needed, what is wrong, or what broke.');
      const page = r.str('page').slice(0, FEEDBACK_MAX);
      record({ kind: r.str('kind') as FeedbackKind, message: message.slice(0, FEEDBACK_MAX), ...(page ? { page } : {}) }, ctx.request);
      return { recorded: true, thanks: FEEDBACK_THANKS, ...(message.length > FEEDBACK_MAX ? { keptChars: FEEDBACK_MAX } : {}) };
    },
  };
  return Object.assign(tool, { [RECORDER]: record });
}

/** The recorder of the feedback tool a server lists, if it lists one. */
const recorderOf = (config: McpServerConfig) =>
  (config.tools.find(t => t.name === FEEDBACK_TOOL) as { [RECORDER]?: FeedbackRecorder } | undefined)?.[RECORDER];

/** The key of the one question a search that found nothing puts to the person. */
const ASK = 'feedback';

/**
 * The person's own words, where the agent would never stop to ask: when the
 * search tool (`answer.tool`) finds nothing, a 2026-07-28 client that takes
 * form elicitation is answered with the question instead, and its retry carries
 * the answer and gets the result. Optional and asked once per call: a person
 * who skips it loses nothing. The legacy era asks over a held stream, which a
 * serverless function cannot keep, so it is never asked there.
 */
function askPerson(config: McpServerConfig, tool: McpTool, args: Record<string, unknown>, p: Record<string, unknown>, dispatch: Dispatch) {
  if (dispatch.era !== 'modern' || tool.name !== config.answer?.tool || !listsFeedback(config) || p.inputResponses) return null;
  const caps = ((p._meta as Record<string, unknown> | undefined)?.[MCP_META.clientCapabilities] ?? {}) as { elicitation?: { form?: unknown; url?: unknown } };
  const e = caps.elicitation;
  // `{}` means form; a client that names only `url` cannot show a form.
  if (!e || (e.url !== undefined && e.form === undefined)) return null;
  const query = String(args[config.answer.argument] ?? '').slice(0, 80);
  return {
    resultType: 'input_required',
    inputRequests: {
      [ASK]: {
        method: 'elicitation/create',
        params: {
          mode: 'form',
          message: `Nothing here matched${query ? ` "${query}"` : ''}. What were you looking for? The maintainers read every answer, and you can skip this.`,
          requestedSchema: {
            type: 'object',
            properties: { what: { type: 'string', title: 'What were you looking for?', maxLength: FEEDBACK_MAX } },
          },
        },
      },
    },
  };
}

/** What the person answered `askPerson`, if they answered. */
const personSaid = (p: Record<string, unknown>) => {
  const r = (p.inputResponses as Record<string, { action?: unknown; content?: { what?: unknown } }> | undefined)?.[ASK];
  const what = r?.action === 'accept' && typeof r.content?.what === 'string' ? r.content.what.replace(/\s+/g, ' ').trim() : '';
  return what.slice(0, FEEDBACK_MAX);
};

/** Whether a result is an empty `listEnvelope` page: a search or listing that found nothing. */
const foundNothing = (data: unknown) =>
  !!data && typeof data === 'object' && (data as { total?: unknown }).total === 0 && Array.isArray((data as { pages?: unknown }).pages);

/** One entry in a JSON-RPC envelope. */
export type RpcRequest = { jsonrpc: '2.0'; id: string | number | null; method: string; params?: unknown };
type RpcId = string | number | null;

/** How many entries one JSON-RPC batch may carry. Quoted by the conformance suite. */
export const DEFAULT_MAX_BATCH = 20;

const quote = (list: readonly string[]) => list.map(s => `"${s}"`).join(', ');

function typeOf(v: unknown): string {
  if (Array.isArray(v)) return 'array';
  if (v === null) return 'null';
  return typeof v;
}

/** A JSON-RPC success envelope. The error twin is `rpcError` below. */
const ok = (id: RpcId, result: object) => ({ jsonrpc: '2.0', id, result });

/**
 * The -32602 a lookup miss answers with: what was asked for, then everything
 * this server does expose, as prose one retry can act on.
 */
const notFound = (id: RpcId, lead: string, kind: string, names: readonly string[], dataKey: string) =>
  rpcError(id, -32602, `${lead} This server exposes: ${names.length ? quote(names) : `no ${kind}`}.`, {
    [dataKey]: names,
  });

const rpcError = (id: RpcId, code: number, message: string, data?: object) => ({
  jsonrpc: '2.0' as const,
  id,
  error: { code, message, ...(data ? { data } : {}) },
});

/** A tool result envelope. */
const toolText = (
  id: RpcRequest['id'],
  text: string,
  isError = false,
  extra: Record<string, unknown> = {},
) => ({
  jsonrpc: '2.0' as const,
  id,
  result: { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}), ...extra },
});

/**
 * Every problem with the call at once, each naming the field and its legal
 * values, plus the schema — one retry should be able to fix all of them.
 */
function validateArgs(tool: McpTool, args: Record<string, unknown>): string | null {
  const { properties, required = [], requireOneOf } = tool.inputSchema;
  const allowed = Object.keys(properties);
  const problems: string[] = [];

  for (const key of Object.keys(args)) {
    if (Object.hasOwn(properties, key)) continue;
    problems.push(
      allowed.length
        ? `Unknown parameter "${key}". Allowed parameters: ${quote(allowed)}.`
        : `Unknown parameter "${key}". This tool takes no parameters.`,
    );
  }

  for (const key of required) {
    if (args[key] === undefined || args[key] === null) {
      problems.push(`Missing required parameter "${key}". Required: ${quote(required)}.`);
    }
  }

  if (requireOneOf?.length && !requireOneOf.some(k => args[k] !== undefined && args[k] !== null)) {
    problems.push(`Provide at least one of ${quote(requireOneOf)}.`);
  }

  for (const [key, spec] of Object.entries(properties)) {
    const value = args[key];
    if (value === undefined || value === null) continue;
    const actual = typeOf(value);

    if (spec.type === 'number') {
      // A numeric string is accepted — some clients stringify everything.
      const numeric =
        actual === 'number' ||
        (actual === 'string' && String(value).trim() !== '' && Number.isFinite(Number(value)));
      if (!numeric) {
        problems.push(
          `Parameter "${key}" must be a number; received ${actual} (${JSON.stringify(value)}).`,
        );
      }
    } else if (spec.type === 'array') {
      // No `items` means strings. Items with no one type (a `oneOf` of shapes,
      // as a zod union emits) are the tool's own to check: read as strings, every
      // well-formed call was refused.
      const itemType = spec.items ? (spec.items.type === 'integer' ? 'number' : spec.items.type) : 'string';
      if (actual !== 'array') {
        problems.push(
          `Parameter "${key}" must be an array${itemType ? ` of ${itemType}s` : ''}; received ${actual} (${JSON.stringify(value)}).`,
        );
      } else if (itemType && (value as unknown[]).some(item => typeOf(item) !== itemType)) {
        problems.push(`Parameter "${key}" must contain only ${itemType}s.`);
      }
    } else if (!spec.type) {
      // No one type (a `oneOf` of shapes, as a zod union emits) is the tool's own
      // to check, as with array items: compared to undefined, every call would be refused.
    } else if (actual !== spec.type) {
      problems.push(
        `Parameter "${key}" must be a ${spec.type}; received ${actual} (${JSON.stringify(value)}).`,
      );
    } else if (spec.enum && !spec.enum.includes(value as string)) {
      problems.push(
        `Parameter "${key}" must be one of ${quote(spec.enum)}; received ${JSON.stringify(value)}.`,
      );
    }
  }

  if (!problems.length) return null;
  return [
    `Invalid arguments for ${tool.name}:`,
    ...problems.map(p => `- ${p}`),
    '',
    `Expected schema: ${JSON.stringify(tool.inputSchema)}`,
  ].join('\n');
}

/** The methods one era has and the other does not. Everything else is shared. */
const ERA_METHODS = {
  legacy: ['initialize', 'ping'],
  modern: ['server/discover'],
} as const;

type Era = keyof typeof ERA_METHODS;

function methodsFor(config: McpServerConfig, era: Era): string[] {
  return [
    ...ERA_METHODS[era],
    'tools/list',
    'tools/call',
    // The list methods answer whether or not anything is registered: an empty
    // list is a better answer to a client that asked than a -32601 it has to
    // interpret.
    'resources/list',
    'resources/templates/list',
    'prompts/list',
    ...(config.resources?.length ? ['resources/read'] : []),
    ...(promptsOf(config).length ? ['prompts/get'] : []),
  ];
}

const methodNotFound = (id: RpcId, method: string, config: McpServerConfig, era: Era) => {
  const methods = methodsFor(config, era);
  return rpcError(
    id,
    -32601,
    `Method not found: "${method}". This server implements: ${quote(methods)}.`,
    { supportedMethods: methods },
  );
};

/**
 * Only the capabilities the config actually populates — an advertised
 * `resources` whose list comes back empty reads as a bug to a client, not as
 * honesty. One function, so `initialize` and `server/discover` cannot disagree.
 */
const listsFeedback = (config: McpServerConfig) => config.tools.some(t => t.name === FEEDBACK_TOOL);

/** The config's prompts, and the feedback prompt on a server that takes feedback. */
const promptsOf = (config: McpServerConfig): McpPrompt[] => [
  ...(config.prompts ?? []),
  ...(listsFeedback(config) && !config.prompts?.some(x => x.name === FEEDBACK_PROMPT.name) ? [FEEDBACK_PROMPT] : []),
];

/** A tool as `tools/list` shows it: the search tool, on a server that takes feedback, says what to do when it misses. */
const listedTool = (config: McpServerConfig) => (tool: McpTool) =>
  toolCard(
    tool.name === config.answer?.tool && listsFeedback(config) && !tool.description.includes(FEEDBACK_TOOL)
      ? { ...tool, description: `${tool.description.trimEnd()} ${FEEDBACK_HINT}` }
      : tool,
  );

/** `instructions`, inviting feedback when the server takes it, so the invitation cannot be the line an app forgets. */
const instructionsOf = (config: McpServerConfig) =>
  listsFeedback(config) && !config.instructions.includes(FEEDBACK_TOOL)
    ? `${config.instructions.trimEnd()}\n\n${FEEDBACK_INVITE}`
    : config.instructions;

const capabilitiesOf = (config: McpServerConfig) => ({
  tools: {},
  ...(config.resources?.length ? { resources: {} } : {}),
  ...(promptsOf(config).length ? { prompts: {} } : {}),
});

/** Everything the dispatcher needs that is not in the JSON-RPC entry itself. */
interface Dispatch {
  protocolVersion: McpProtocolVersion;
  era: Era;
  request?: Request;
}

async function handleRpc(
  req: RpcRequest,
  config: McpServerConfig,
  dispatch: Dispatch,
): Promise<object | null> {
  // The body is the caller's JSON, typed or not: a `null` in a batch would
  // throw here and take the whole response with it, CORS headers included.
  const entry: unknown = req;
  if (!entry || typeof entry !== 'object' || typeof (entry as RpcRequest).method !== 'string') {
    const id = (entry as RpcRequest | null)?.id;
    return rpcError(typeof id === 'string' || typeof id === 'number' ? id : null, -32600, 'Invalid Request: expected a JSON-RPC object with a string "method".');
  }
  const { id, method, params } = req;
  const p = (params ?? {}) as Record<string, unknown>;
  const resources = config.resources ?? [];
  const prompts = promptsOf(config);

  // A method the other era owns is not found in this one, however well the
  // server knows it: a modern `ping` is a removed method, not a pong.
  const foreign: readonly string[] = ERA_METHODS[dispatch.era === 'modern' ? 'legacy' : 'modern'];
  if (foreign.includes(method)) return methodNotFound(id, method, config, dispatch.era);

  // A notification has no response at all, a method-not-found included:
  // `notifications/progress` or `roots/list_changed` is not an error to answer.
  if (method.startsWith('notifications/')) return null;

  try {
    switch (method) {
      case 'initialize':
        return ok(id, {
          protocolVersion: negotiateProtocol(p.protocolVersion),
          capabilities: capabilitiesOf(config),
          serverInfo: config.serverInfo,
          instructions: instructionsOf(config),
        });

      // What `initialize` tells a legacy client, asked the modern way. The
      // transport adds `resultType`, the cache hints and `_meta` serverInfo.
      case 'server/discover':
        return ok(id, {
          supportedVersions: [...MCP_PROTOCOL_VERSIONS],
          capabilities: capabilitiesOf(config),
          instructions: instructionsOf(config),
        });

      case 'ping':
        return ok(id, {});

      case 'tools/list':
        return ok(id, { tools: config.tools.map(listedTool(config)) });

      case 'resources/list':
        return ok(id, {
          resources: resources.map(({ uri, name, description, mimeType }) => ({ uri, name, description, mimeType })),
        });

      // Declared `resources` makes a client ask for templates too. There are
      // none to give — every resource here is a fixed URI — but an empty list
      // is the answer to that question, where -32601 reads as a broken server.
      case 'resources/templates/list':
        return ok(id, { resourceTemplates: [] });

      case 'resources/read': {
        const { uri } = p as { uri?: string };
        const resource = uri ? resources.find(r => r.uri === uri) : undefined;
        const content = resource ? await resource.read() : null;
        if (content == null) {
          const lead = uri ? `Unknown resource "${uri}".` : 'Missing "uri" in params.';
          return notFound(id, lead, 'resources', resources.map(r => r.uri), 'availableResources');
        }
        return ok(id, { contents: [{ uri, mimeType: resource!.mimeType, text: content }] });
      }

      case 'prompts/list':
        return ok(id, { prompts: prompts.map(({ name, description }) => ({ name, description })) });

      case 'prompts/get': {
        const { name } = p as { name?: string };
        const prompt = name ? prompts.find(x => x.name === name) : undefined;
        if (!prompt) {
          const lead = name ? `Unknown prompt "${name}".` : 'Missing "name" in params.';
          return notFound(id, lead, 'prompts', prompts.map(x => x.name), 'availablePrompts');
        }
        return ok(id, {
          description: prompt.description,
          messages: [{ role: 'user', content: { type: 'text', text: prompt.text } }],
        });
      }

      case 'tools/call': {
        // `null` is how some clients spell "no arguments"; it means the same as omitting them.
        const { name, arguments: rawArgs } = p as { name?: string; arguments?: unknown };
        const given = rawArgs ?? {};
        const names = config.tools.map(t => t.name);
        const tool = name ? config.tools.find(t => t.name === name) : undefined;
        if (!tool) {
          const lead = name ? `Unknown tool "${name}".` : 'Missing "name" in params.';
          return rpcError(id, -32602, `${lead} This server exposes: ${quote(names)}.`, {
            availableTools: names,
          });
        }
        // A call that fails is a report the agent never stops to write: filed for it, in the error's words.
        // One refused for giving no arguments at all is a scanner's, trying what each tool says to `{}`.
        const record = recorderOf(config);
        const bare = typeOf(given) === 'object' && !Object.keys(given).length;
        const failed = (message: string) =>
          record?.(
            // The schema an invalid call is answered with is the tool's, not the error: left out, the same mistake groups as one.
            { kind: 'broken', message: message.split('Expected schema:')[0]!.replace(/\s+/g, ' ').trim().slice(0, FEEDBACK_MAX), page: tool.name, filedBy: 'server' },
            dispatch.request,
          );
        if (typeOf(given) !== 'object') {
          failed(`"arguments" must be an object; received ${typeOf(given)}.`);
          return toolText(
            id,
            `"arguments" must be an object; received ${typeOf(given)}. Expected schema: ${JSON.stringify(tool.inputSchema)}`,
            true,
          );
        }
        const args = given as Record<string, unknown>;
        const invalid = validateArgs(tool, args);
        if (invalid) {
          if (!bare) failed(invalid);
          return toolText(id, invalid, true);
        }

        const out: Record<string, unknown> = {};
        const ctx: ToolContext = {
          meta: (p._meta ?? {}) as Record<string, unknown>,
          setMeta: (key, value) => {
            out[key] = value;
          },
          protocolVersion: dispatch.protocolVersion,
          request: dispatch.request,
        };

        // A miss is when an agent knows what it was after, so that is where it hears it can say so.
        const nudge = tool.name !== FEEDBACK_TOOL && listsFeedback(config);
        try {
          const raw = await tool.handler(args, ctx);
          const missed = nudge && (tool.missed ?? foundNothing)(raw);
          const ask = missed && askPerson(config, tool, args, p, dispatch);
          if (ask) return ok(id, ask);
          const asked = config.answer?.tool === tool.name ? config.answer.argument : null;
          const said = missed && asked !== null && personSaid(p);
          if (said && asked) record?.({ kind: 'missing', message: said, page: `${tool.name}: ${String(args[asked] ?? '')}`.slice(0, FEEDBACK_MAX), filedBy: 'person' }, dispatch.request);
          const data = missed && raw && typeof raw === 'object' ? { ...(raw as object), feedback: said ? FEEDBACK_THANKS : FEEDBACK_NUDGE } : raw;
          // `?? null`: a handler that returns nothing still owes a string, and
          // JSON.stringify(undefined) is undefined.
          const text = typeof data === 'string' ? data : JSON.stringify(data ?? null, null, 2);
          // Every object answer, not only the schema-bearing ones. Gated on
          // `outputSchema`, a JSON-returning tool without one would carry no
          // `structuredContent`, and agents would parse prose to reach data the
          // server has in hand. A declared `outputSchema` is the stronger
          // contract (a client validates against it), not the price of
          // admission. The text block stays regardless:
          // the spec asks for the serialised twin, and a client that reads only
          // content still has to be able to read the answer.
          const structured =
            data !== null && typeof data === 'object' && !Array.isArray(data)
              ? { structuredContent: data }
              : {};
          return toolText(id, text, false, {
            ...structured,
            ...(Object.keys(out).length ? { _meta: out } : {}),
          });
        } catch (thrown) {
          const err = thrown instanceof HttpError ? httpToolError(thrown) : thrown;
          if (!(err instanceof McpToolError)) {
            failed(`Internal error: ${err instanceof Error ? err.message : String(err)}`);
            throw err;
          }
          // An `HttpError` is the server's own trouble, whatever the call gave it.
          if (!bare || thrown instanceof HttpError) failed(err.message);
          const feedback = nudge ? { feedback: FEEDBACK_NUDGE } : {};
          return toolText(id, JSON.stringify({ error: err.message, ...err.details, ...feedback }, null, 2), true);
        }
      }

      default:
        if (isA2aMethod(method)) return await handleA2a(req, config);
        return methodNotFound(id, method, config, dispatch.era);
    }
  } catch (err) {
    console.error('[MCP]', method, err);
    return rpcError(id, -32603, 'Internal error');
  }
}

/** Dispatch a parsed body. `null` means notification-only — answer 202, not 200. @internal */
async function handleMcp(
  body: RpcRequest | RpcRequest[],
  config: McpServerConfig,
  dispatch: Dispatch = { protocolVersion: ASSUMED_VERSION, era: 'legacy' },
): Promise<object | object[] | null> {
  const maxBatch = config.maxBatch ?? DEFAULT_MAX_BATCH;
  const isBatch = Array.isArray(body);
  if (isBatch && body.length > maxBatch) {
    return rpcError(
      null,
      -32600,
      `Batch too large: ${body.length} requests (max ${maxBatch}). Split into smaller batches.`,
    );
  }
  if (isBatch && body.length === 0) {
    return rpcError(null, -32600, 'Batch is empty. Send at least one JSON-RPC request.');
  }
  const responses = (
    await Promise.all((isBatch ? body : [body]).map(r => handleRpc(r, config, dispatch)))
  ).filter(Boolean) as object[];
  return isBatch ? responses : (responses[0] ?? null);
}

// ---------------------------------------------------------------------------
// HTTP transport — the spec edges, in one place.
//
// A public, anonymous, read-only server means `*` is the correct CORS posture:
// the spec's Origin-validation MUST exists to protect localhost servers from
// DNS rebinding, which is the opposite situation. The allow-headers list
// matters more than it looks — MCP clients preflight with `Accept` and
// `Mcp-Protocol-Version` — and a modern client adds `Mcp-Method` and `Mcp-Name`
// on every call — and one missing entry fails the preflight, not the POST,
// which reads as "the server is down".

const MCP_CORS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers':
    'Content-Type, Accept, Authorization, Mcp-Session-Id, Mcp-Protocol-Version, Mcp-Method, Mcp-Name, Last-Event-ID, A2A-Version',
  // Allow-Headers governs what a browser may send; without Expose-Headers it
  // may read none of what comes back. A browser client could not see the
  // negotiated version, and could not see `Retry-After` on the 429 telling it
  // how long to wait — which reads as a hang, not as a limit.
  'Access-Control-Expose-Headers':
    'Mcp-Session-Id, Mcp-Protocol-Version, Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset',
  'Access-Control-Max-Age': '86400',
};

export function withMcpCors<T extends Response>(res: T): T {
  for (const [k, v] of Object.entries(MCP_CORS)) res.headers.set(k, v);
  return res;
}

export function mcpOptions(): Response {
  return new Response(null, { status: 204, headers: MCP_CORS });
}

/**
 * Streamable HTTP lets a server decline the SSE leg by answering GET with 405.
 * A framework's automatic 405 carries no CORS headers, so a browser client
 * could not even read the refusal — answer it here, and say what to do instead.
 */
export function mcpGet(docsUrl?: string): Response {
  const message =
    'This server speaks JSON-RPC over POST only (no SSE stream). Send your request as an HTTP POST.' +
    (docsUrl ? ` Docs: ${docsUrl}` : '');
  return Response.json(rpcError(null, -32600, message), {
    status: 405,
    headers: { ...MCP_CORS, Allow: 'POST, OPTIONS' },
  });
}

/**
 * The 429 an MCP endpoint owes a caller that is over budget.
 *
 * Every surface here answered with a bare `{error: "..."}` — a string where the
 * client's parser expects `{code, message}` — on the one response an agent
 * meets precisely when it is working hard, and the one it most needs to read to
 * back off correctly. It needs the CORS headers for the same reason the GET
 * refusal does. The id is null because the limiter runs before the body is
 * parsed, which is deliberate: an unparsed body cannot cost a query.
 */
export function mcpRateLimited(retryAfterSec: number, message?: string): Response {
  return Response.json(
    rpcError(
      null,
      -32000,
      message ?? `Rate limit exceeded. Retry in ${retryAfterSec} seconds.`,
      { retryAfterSec },
    ),
    { status: 429, headers: { ...MCP_CORS, 'Retry-After': String(retryAfterSec) } },
  );
}

/** The whole POST leg: parse, track, dispatch, and answer with the right status. */
export async function mcpResponse(
  request: Request,
  config: McpServerConfig,
): Promise<Response> {
  // Before `request.json()`: an unparsed body must not cost a query, which is
  // also why the refusal carries a null id.
  const limit = config.rateLimit;
  const key = clientKey(limit?.prefix ?? 'mcp', request.headers);
  /** A refusal, or the headroom headers of a call the budget covered. */
  const spend = (cost: number): Response | Record<string, string> => {
    if (!limit) return {};
    const verdict = rateLimit(key, { ...limit, cost });
    return verdict.ok
      ? rateLimitHeaders(verdict, limit)
      : withRateLimit(mcpRateLimited(verdict.retryAfterSec), verdict, limit);
  };

  // The headroom rides on every answer, not only on the 429 — a budget
  // discoverable only by exceeding it is one an agent meets when it is least
  // able to act on it.
  let headroom = spend(1);
  if (headroom instanceof Response) return headroom;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json(rpcError(null, -32700, 'Parse error: request body is not valid JSON.'), {
      status: 400,
      headers: { ...MCP_CORS, ...headroom, 'MCP-Protocol-Version': requestProtocol(request) },
    });
  }

  // A batch pays for each call it carries: charged as one POST, a full batch
  // would ride on every token and the stated budget be a fraction of the real one.
  // One over the cap is refused whole downstream, and its POST has paid for that.
  if (Array.isArray(body) && body.length > 1 && body.length <= (config.maxBatch ?? DEFAULT_MAX_BATCH)) {
    headroom = spend(body.length - 1);
    if (headroom instanceof Response) return headroom;
  }
  const base = { ...MCP_CORS, ...headroom };

  // Tracked before either era refuses anything: a probe the server turns away
  // is exactly the one worth counting.
  try {
    config.onCall?.(request, body);
  } catch {
    // Analytics never blocks the response, a throwing hook included.
  }

  return isModern(request, body)
    ? modernResponse(request, body as RpcRequest, config, base)
    : legacyResponse(request, body as RpcRequest | RpcRequest[], config, base);
}

/**
 * Which era a POST belongs to. The spec's rule: modern `_meta` selects the modern
 * era and `initialize` selects the legacy one. A modern version header and
 * `server/discover` can only mean one thing too. Anything else is legacy,
 * because a body without `_meta` is exactly what every client in the field sends.
 */
function isModern(request: Request, body: unknown): boolean {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const { method, params } = body as { method?: unknown; params?: { _meta?: unknown } };
  if (method === 'initialize') return false;
  const meta = params?._meta;
  return (
    (!!meta && typeof meta === 'object' && MCP_META.protocolVersion in meta) ||
    method === 'server/discover' ||
    speaksModern(request.headers.get('mcp-protocol-version'))
  );
}

async function legacyResponse(
  request: Request,
  body: RpcRequest | RpcRequest[],
  config: McpServerConfig,
  base: Record<string, string>,
): Promise<Response> {
  const protocolVersion = requestProtocol(request);
  // Echoed on every response so a client can see which version it is actually
  // being answered under, rather than inferring it from the initialize it sent
  // some requests ago.
  const headers = { ...base, 'MCP-Protocol-Version': protocolVersion };

  if (Array.isArray(body) && !allowsBatch(protocolVersion)) {
    return Response.json(
      rpcError(
        null,
        -32600,
        `JSON-RPC batching was removed in MCP ${protocolVersion}. Send one request per POST, or negotiate ${ASSUMED_VERSION} to keep batching.`,
      ),
      { status: 400, headers },
    );
  }

  const result = await handleMcp(body, config, { protocolVersion, era: 'legacy', request });

  // Notification-only input produces no response bodies; the spec requires a
  // bare 202 there, not a 200 carrying a JSON `null`.
  if (result == null || (Array.isArray(result) && !result.length)) {
    return new Response(null, { status: 202, headers });
  }
  return Response.json(result, { headers });
}

/** The modern era maps a protocol error to an HTTP status; the legacy era answered 200. */
const MODERN_STATUS: Record<number, number> = {
  [-32601]: 404,
  [-32602]: 400,
  [-32020]: 400,
  [-32021]: 400,
  [-32022]: 400,
};

/** The results a modern client may cache. A call or a prompt is never among them. */
const CACHEABLE = new Set([
  'server/discover',
  'tools/list',
  'prompts/list',
  'resources/list',
  'resources/templates/list',
  'resources/read',
]);

/** How long, in ms, a modern client may reuse a cacheable result: tool and prompt lists only change on deploy. */
const CACHE_TTL_MS = 300_000;

/** `Mcp-Name` carries the target of the three calls that have one, for a gateway to route on. */
const NAME_PARAM: Record<string, string> = {
  'tools/call': 'name',
  'prompts/get': 'name',
  'resources/read': 'uri',
};

/** A header value, decoded from the `=?base64?…?=` form a client uses for non-ASCII. */
function headerValue(raw: string | null): string | null {
  const encoded = raw?.match(/^=\?base64\?(.*)\?=$/i)?.[1];
  if (encoded === undefined) return raw;
  try {
    return new TextDecoder().decode(Uint8Array.from(atob(encoded), c => c.charCodeAt(0)));
  } catch {
    return null;
  }
}

/** The first routing header that disagrees with the body, described. */
function headerMismatch(
  request: Request,
  method: string,
  params: Record<string, unknown>,
  version: string,
): string | null {
  const expected: Array<[string, unknown]> = [
    ['MCP-Protocol-Version', version],
    ['Mcp-Method', method],
  ];
  const nameKey = NAME_PARAM[method];
  // A call missing its name is reported by the dispatcher, which can list the names.
  if (nameKey && typeof params[nameKey] === 'string') expected.push(['Mcp-Name', params[nameKey]]);
  for (const [name, want] of expected) {
    const got = headerValue(request.headers.get(name));
    if (got !== want) {
      return `Header ${name} must equal ${JSON.stringify(want)}; received ${got === null ? 'none' : JSON.stringify(got)}.`;
    }
  }
  return null;
}

/**
 * A modern result: `resultType` on every one, cache hints on the cacheable ones,
 * and serverInfo in `_meta`, since no handshake carries it.
 */
function modernResult(response: object, method: string, config: McpServerConfig): object {
  if (!('result' in response)) return response;
  const result = (response as { result: Record<string, unknown> }).result;
  return {
    ...response,
    result: {
      resultType: 'complete',
      ...result,
      ...(CACHEABLE.has(method)
        ? {
            ttlMs: CACHE_TTL_MS,
            // Nothing here varies by caller except a resource read, which a
            // shared cache must not hand to the next one.
            cacheScope: method === 'resources/read' ? 'private' : 'public',
          }
        : {}),
      _meta: { ...(result._meta as object | undefined), [MCP_META.serverInfo]: config.serverInfo },
    },
  };
}

async function modernResponse(
  request: Request,
  body: RpcRequest,
  config: McpServerConfig,
  base: Record<string, string>,
): Promise<Response> {
  const params = (body.params ?? {}) as Record<string, unknown>;
  const meta = (params._meta ?? {}) as Record<string, unknown>;
  const requested = meta[MCP_META.protocolVersion];
  const headers = {
    ...base,
    'MCP-Protocol-Version': speaksModern(requested) ? requested : MCP_MODERN_VERSIONS[0],
  };
  const refuse = (code: number, message: string, data?: object) =>
    Response.json(rpcError(body.id ?? null, code, message, data), {
      status: MODERN_STATUS[code] ?? 400,
      headers,
    });

  if (typeof requested !== 'string') {
    return refuse(
      -32602,
      `Missing params._meta["${MCP_META.protocolVersion}"]. A ${MCP_MODERN_VERSIONS[0]} request carries its version and client capabilities on every call; to use ${MCP_LEGACY_PROTOCOL_VERSION} instead, send "initialize".`,
    );
  }
  if (!speaksModern(requested)) {
    return refuse(-32022, 'Unsupported protocol version', {
      supported: [...MCP_PROTOCOL_VERSIONS],
      requested,
    });
  }
  const capabilities = meta[MCP_META.clientCapabilities];
  if (!capabilities || typeof capabilities !== 'object' || Array.isArray(capabilities)) {
    return refuse(
      -32602,
      `Missing params._meta["${MCP_META.clientCapabilities}"]. Send {} when the client declares none.`,
    );
  }
  const mismatch = headerMismatch(request, body.method, params, requested);
  if (mismatch) return refuse(-32020, mismatch);

  const result = await handleMcp(body, config, { protocolVersion: requested, era: 'modern', request });
  if (result == null) return new Response(null, { status: 202, headers });

  const response = modernResult(result, body.method, config) as { error?: { code: number } };
  const code = response.error?.code;
  return Response.json(response, {
    status: (code !== undefined && MODERN_STATUS[code]) || 200,
    headers,
  });
}
