import type { Pool, QueryConfig } from "pg";
import { UnauthorizedError } from "./session";

/** Checks that run at once. Each holds one of the account pool's 10 connections while it reads. */
const RUNNING = 6;
/** How long a request waits for its turn. */
const WAIT_MS = 5_000;
const ACCOUNT_LINE = 256;
const UNKNOWN_LINE = 16;
const ALL_LINES = 2_048;
/** Requests whose account is still being looked up. */
const UNPLACED = 1_024;
const UNPLACED_PER_TOKEN = 256;
/** Sign-ins whose account is remembered after a check. */
const REMEMBERED = 4_096;

/** Better Auth's session tokens. Nothing else is looked up. */
const SESSION_TOKEN = /^[A-Za-z0-9]{32}$/u;
/** The one line of every request whose account the lookup couldn't name. */
const UNKNOWN = Symbol("unknown");
type Line = string | typeof UNKNOWN;

interface Waiting {
  /** Keeps the request alive, because its signal stops firing once the request is collected. */
  readonly request: unknown;
  readonly tokens: readonly string[];
  readonly untilMs: number;
  /** Set once the request is in a line. */
  line?: Line;
  start(): void;
  refuse(error: unknown): void;
}

/**
 * Shares the account database between accounts. When more sign-in checks arrive than run at once, each account
 * waits in its own line and the lines take turns, so one account's burst makes only that account wait.
 */
export interface SignInTurns {
  /** Runs a request's sign-in check when its account's turn comes. */
  forRequest<T extends { user: { id: string } } | null>(
    request: Request,
    check: () => Promise<T>,
  ): Promise<T>;
  /** The same, for an account the caller already knows. */
  forAccount<T>(userId: string, request: Request, check: () => Promise<T>): Promise<T>;
  /** Runs a read of the account database at once. One that can't finish is busy, not a server fault. */
  read<T>(read: () => Promise<T>): Promise<T>;
}

export function createSignInTurns(options: {
  pool: Pick<Pool, "query">;
  /** The name Better Auth gives its session cookie. */
  sessionCookie: string;
  /** The error a request gets when its sign-in can't be checked now. `cause` is the failure, if one was behind it. */
  busy(cause?: unknown): Error;
}): SignInTurns {
  const { busy } = options;
  // The first line is served next, then moves to the end.
  const lines = new Map<Line, Waiting[]>();
  const unplaced = new Set<Waiting>();
  const unplacedPerToken = new Map<string, number>();
  // The account of each sign-in checked lately, so a flood of strangers waiting for a lookup can't keep it out.
  // This only picks a line. Every request is still checked in full.
  const remembered = new Map<string, string>();
  let inLines = 0,
    running = 0,
    lookingUp = false;

  const leave = (waiting: Waiting) => {
    if (waiting.line !== undefined) {
      const line = lines.get(waiting.line)!;
      line.splice(line.indexOf(waiting), 1);
      if (line.length === 0) lines.delete(waiting.line);
      inLines--;
      return;
    }
    unplaced.delete(waiting);
    for (const token of waiting.tokens) {
      const left = unplacedPerToken.get(token)! - 1;
      if (left > 0) unplacedPerToken.set(token, left);
      else unplacedPerToken.delete(token);
    }
  };

  const join = (key: Line, waiting: Waiting) => {
    const line = lines.get(key) ?? [];
    if (line.length >= (key === UNKNOWN ? UNKNOWN_LINE : ACCOUNT_LINE))
      return waiting.refuse(busy());
    line.push(waiting);
    lines.set(key, line);
    waiting.line = key;
    if (++inLines <= ALL_LINES) return;
    let longest = line;
    for (const other of lines.values()) if (other.length > longest.length) longest = other;
    const last = longest.at(-1)!;
    leave(last);
    last.refuse(busy());
  };

  const serve = () => {
    while (running < RUNNING) {
      const next = lines.entries().next();
      if (next.done) return;
      const [key, line] = next.value;
      const waiting = line[0]!;
      leave(waiting);
      // Its timer may be late on a busy server.
      if (waiting.untilMs <= performance.now()) {
        waiting.refuse(busy());
        continue;
      }
      if (lines.delete(key)) lines.set(key, line);
      running++;
      waiting.start();
    }
  };

  // One read at a time names the accounts of everything waiting, so a flood of tokens costs one connection.
  const lookUp = async () => {
    if (lookingUp || unplaced.size === 0) return;
    lookingUp = true;
    const batch = [...unplaced];
    try {
      const found = await options.pool.query<{ token: string; userId: string }>({
        text: 'select "token", "userId" from "session" where "token" = any($1::text[]) and "expiresAt" > now()',
        values: [[...new Set(batch.flatMap(({ tokens }) => tokens))]],
        query_timeout: WAIT_MS,
      } as QueryConfig);
      const accounts = new Map(found.rows.map((row) => [row.token, row.userId]));
      for (const waiting of batch) {
        if (!unplaced.has(waiting)) continue;
        leave(waiting);
        const own = new Set(waiting.tokens.flatMap((token) => accounts.get(token) ?? []));
        // A request with two accounts' sign-ins takes neither account's turns.
        join(own.size === 1 ? [...own][0]! : UNKNOWN, waiting);
      }
    } catch (error) {
      const refusal = busy(error);
      for (const waiting of batch) {
        if (!unplaced.has(waiting)) continue;
        leave(waiting);
        waiting.refuse(refusal);
      }
    }
    lookingUp = false;
    void lookUp();
    serve();
  };

  const wait = (request: Request, tokens: readonly string[], line?: Line) =>
    new Promise<void>((resolve, reject) => {
      const { signal } = request;
      const settle = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", cancelled);
      };
      const waiting: Waiting = {
        request,
        tokens,
        untilMs: performance.now() + WAIT_MS,
        start() {
          settle();
          resolve();
        },
        refuse(error) {
          settle();
          reject(error);
        },
      };
      const cancelled = () => {
        leave(waiting);
        waiting.refuse(signal.reason);
      };
      const timer = setTimeout(() => {
        leave(waiting);
        waiting.refuse(busy());
      }, WAIT_MS);
      signal.addEventListener("abort", cancelled, { once: true });
      if (line !== undefined) {
        join(line, waiting);
        return serve();
      }
      if (
        unplaced.size >= UNPLACED ||
        tokens.some((token) => (unplacedPerToken.get(token) ?? 0) >= UNPLACED_PER_TOKEN)
      )
        return waiting.refuse(busy());
      unplaced.add(waiting);
      for (const token of tokens)
        unplacedPerToken.set(token, (unplacedPerToken.get(token) ?? 0) + 1);
      void lookUp();
    });

  const read = async <T>(check: () => Promise<T>): Promise<T> => {
    try {
      return await check();
    } catch (error) {
      if ((error as { statusCode?: unknown } | null)?.statusCode === 401)
        throw new UnauthorizedError();
      throw busy(error);
    }
  };

  const take = async <T>(
    request: Request,
    tokens: readonly string[],
    line: Line | undefined,
    check: () => Promise<T>,
  ): Promise<T> => {
    request.signal.throwIfAborted();
    if (running < RUNNING && inLines === 0 && unplaced.size === 0) running++;
    // The turn that ends this wait has already counted it as running.
    else await wait(request, tokens, line);
    try {
      return await read(check);
    } finally {
      running--;
      serve();
    }
  };

  return {
    forRequest(request, check) {
      const values = presented(request.headers, options.sessionCookie);
      // Better Auth reads nothing for a request that presents no sign-in.
      if (values.length === 0) return read(check);
      const tokens = [...new Set(values.map(sessionToken))].filter((token) =>
        SESSION_TOKEN.test(token),
      );
      if (tokens.length !== 1)
        return take(request, tokens, tokens.length === 0 ? UNKNOWN : undefined, check);
      const [token] = tokens as [string];
      return take(request, tokens, remembered.get(token), async () => {
        const session = await check();
        remembered.delete(token);
        if (session) remembered.set(token, session.user.id);
        if (remembered.size > REMEMBERED) remembered.delete(remembered.keys().next().value!);
        return session;
      });
    },
    forAccount: (userId, request, check) => take(request, [], userId, check),
    read,
  };
}

/** The values Better Auth may read a session from: the bearer value, and the first cookie of its name. */
function presented(headers: Headers, sessionCookie: string): string[] {
  const values: string[] = [];
  const bearer = /^bearer (.*)$/iu.exec(headers.get("authorization") ?? "")?.[1]?.trim();
  if (bearer) values.push(bearer);
  for (const cookie of (headers.get("cookie") ?? "").split(";")) {
    const equals = cookie.indexOf("=");
    if (equals === -1 || cookie.slice(0, equals).trim() !== sessionCookie) continue;
    const value = cookie.slice(equals + 1).trim();
    values.push(value.startsWith('"') ? value.slice(1, -1) : value);
    break;
  }
  return values;
}

/** The token in a value that may be signed, as `token.signature`, and encoded. */
function sessionToken(value: string): string {
  let decoded = value;
  try {
    decoded = decodeURIComponent(value);
  } catch {}
  return decoded.split(".", 1)[0]!;
}
