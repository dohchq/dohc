import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { z } from "zod";
import { trackInternalLoopbackServer } from "../security/internalLoopbackPorts";

// dohc's side of T3 Code's interface for outside programs: find T3 Code's
// server on this computer, sign in once with the person's Allow, and call its
// thread tools. dohc reaches T3 Code only here, and only on this computer
// (docs/engineering/adr/0016-chat-forwards-to-an-agent-thread.md).
//
// dohc cannot tell which program answers at an address. Another program
// running as the same person can take T3 Code's port, or rewrite the file
// that names it, and receive what dohc sends there.

/** Why T3 Code could not be used. Each reason is a state a person can act on. */
export type T3CodeProblem =
  /** T3 Code's server is not answering on this computer. */
  | "not-running"
  /** T3 Code's file names a server that is not on this computer. dohc sends its sign-in nowhere else. */
  | "not-this-computer"
  /** The person has not allowed dohc in T3 Code, declined, or the sign-in ran out. */
  | "not-allowed"
  /** The thread runs with more access than the person gave dohc on T3 Code's page. */
  | "needs-more-access"
  /** The thread is no longer in T3 Code. */
  | "thread-gone"
  /** T3 Code has no run with this id in the thread. */
  | "run-gone"
  /** dohc could not make or use its own sign-in code. T3 Code's page can still allow dohc. */
  | "cannot-allow-here"
  /** Someone already answered the question, in T3 Code or in dohc. */
  | "question-answered"
  /** The question no longer waits for an answer. */
  | "question-closed"
  /** T3 Code refused the call for another reason. */
  | "refused"
  /** T3 Code answered in a shape dohc does not know. */
  | "unexpected";

export class T3CodeError extends Error {
  constructor(
    readonly problem: T3CodeProblem,
    message: string,
  ) {
    // Never without words: they are shown to the person, and T3 Code may send none.
    super(message.trim() === "" ? "T3 Code refused the call." : message);
    this.name = "T3CodeError";
  }
}

export interface T3CodeAddress {
  origin: string;
  version: string | null;
}

const RuntimeFile = z.object({ origin: z.string(), serverVersion: z.string().optional() });

/**
 * `origin` when it is plain http on this computer by number, spelled as T3
 * Code writes it, else null. A host name is refused: it can resolve elsewhere.
 */
export function t3CodeOriginOnThisComputer(origin: string): string | null {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return null;
  }
  const onThisComputer = url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  return url.protocol === "http:" &&
    onThisComputer &&
    url.username === "" &&
    url.password === "" &&
    url.origin === origin.replace(/\/$/u, "")
    ? url.origin
    : null;
}

/**
 * Where T3 Code's server answers, from the file it keeps while it runs.
 * Null when there is no such file. Throws when the file names a server that
 * is not on this computer.
 */
export async function readT3CodeAddress(home: string): Promise<T3CodeAddress | null> {
  let text: string;
  try {
    text = await readFile(join(home, "userdata", "server-runtime.json"), "utf8");
  } catch {
    return null;
  }
  let file: z.infer<typeof RuntimeFile>;
  try {
    file = RuntimeFile.parse(JSON.parse(text));
  } catch {
    return null;
  }
  const origin = t3CodeOriginOnThisComputer(file.origin);
  if (origin === null)
    throw new T3CodeError("not-this-computer", "T3 Code's server is not on this computer.");
  return { origin, version: file.serverVersion ?? null };
}

type Fetch = typeof fetch;

// A redirect is refused, so nothing dohc sends follows T3 Code's address
// anywhere else. A request its caller stopped fails with the caller's reason.
async function answerOf(fetcher: Fetch, url: string, init?: RequestInit): Promise<Response> {
  try {
    return await fetcher(url, { ...init, redirect: "error" });
  } catch {
    if (init?.signal?.aborted && init.signal.reason instanceof T3CodeError)
      throw init.signal.reason;
    throw new T3CodeError("not-running", "T3 Code is not answering on this computer.");
  }
}

async function jsonOf(response: Response): Promise<unknown> {
  try {
    return (await response.json()) as unknown;
  } catch {
    throw new T3CodeError("unexpected", "T3 Code sent an answer dohc could not read.");
  }
}

/** Drops an answer dohc will not read, so its connection is freed, and fails with `error`. */
async function refuse(response: Response, error: T3CodeError): Promise<never> {
  await response.body?.cancel().catch(() => undefined);
  throw error;
}

function shaped<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success)
    throw new T3CodeError("unexpected", "T3 Code sent an answer dohc could not read.");
  return parsed.data;
}

const base64Url = (bytes: Buffer) => bytes.toString("base64url");

const SignInMetadata = z.object({
  issuer: z.string(),
  authorization_endpoint: z.string(),
  token_endpoint: z.string(),
  registration_endpoint: z.string(),
});
const RegisteredClient = z.object({ client_id: z.string().min(1) });
// A server may spell the token type in any case.
const IssuedToken = z.object({
  access_token: z.string().min(1),
  token_type: z.string().refine((type) => type.toLowerCase() === "bearer"),
  expires_in: z.number().positive(),
});

/**
 * What dohc may do in T3 Code, in T3 Code's own words for a thread's mode.
 * dohc can message a thread that runs with this mode or less.
 */
export const T3_CODE_ACCESS = [
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
] as const;
export type T3CodeAccess = (typeof T3_CODE_ACCESS)[number];

export interface T3CodeSignIn {
  /** The address T3 Code issued it at. dohc sends the token nowhere else. */
  origin: string;
  token: string;
  expiresAtMs: number;
  /** What the person allowed in dohc. Null when they chose on T3 Code's page, which does not tell dohc. */
  access: T3CodeAccess | null;
}

/** How long the person has to answer in T3 Code before the sign-in gives up. */
export const T3_CODE_ALLOW_TIMEOUT_MS = 5 * 60_000;

const ALLOWED_PAGE =
  '<!doctype html><meta charset="utf-8"><title>dohc</title><p>dohc can now reach T3 Code. You can close this tab.</p>';
const DECLINED_PAGE =
  '<!doctype html><meta charset="utf-8"><title>dohc</title><p>T3 Code did not allow dohc. You can close this tab.</p>';

interface Redirect {
  uri: string;
  code: Promise<string>;
  close(): void;
}

// T3 Code sends the person's browser here with the code. Only this computer
// can reach the listener, and only the answer that carries this sign-in's
// state is taken. The page reaches the browser before the sign-in goes on.
async function listenForRedirect(input: { state: string; issuer: string }): Promise<Redirect> {
  let settle!: { resolve(code: string): void; reject(error: Error): void };
  const code = new Promise<string>((resolve, reject) => {
    settle = { resolve, reject };
  });
  // The caller awaits the code only after it opens the browser.
  code.catch(() => undefined);
  const server = createServer((request, response) => {
    // Any program on this computer can send the listener a request, so a path that is not a URL is refused like any other.
    let url: URL | null;
    try {
      url = new URL(request.url ?? "/", "http://127.0.0.1");
    } catch {
      url = null;
    }
    if (
      url === null ||
      request.method !== "GET" ||
      url.pathname !== "/t3-code" ||
      url.searchParams.get("state") !== input.state
    ) {
      response.writeHead(404, { connection: "close" }).end();
      return;
    }
    const issuer = url.searchParams.get("iss");
    const got = url.searchParams.get("code");
    const allowed = got !== null && got !== "" && (issuer === null || issuer === input.issuer);
    const answered = () => {
      if (allowed) settle.resolve(got);
      else settle.reject(new T3CodeError("not-allowed", "T3 Code did not allow dohc."));
    };
    // The browser's connection can drop before the page is written. The answer still counts.
    response.once("close", answered);
    response.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      connection: "close",
    });
    response.end(allowed ? ALLOWED_PAGE : DECLINED_PAGE, answered);
  });
  trackInternalLoopbackServer(server);
  // A connection that never sends a request cannot hold the listener open.
  server.headersTimeout = 5_000;
  server.requestTimeout = 5_000;
  server.unref();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  return {
    uri: `http://127.0.0.1:${(server.address() as AddressInfo).port}/t3-code`,
    code,
    close() {
      server.close();
      server.closeIdleConnections();
    },
  };
}

const Decided = z.object({ redirectTo: z.string() });

// The code T3 Code hands back when dohc approved its own request. T3 Code
// answers with the address it would send a browser to. Only an address that
// is this sign-in's own, with its state, is read, and nothing is sent to it.
function codeFromRedirect(
  redirectTo: string,
  expected: { uri: string; state: string; issuer: string },
): string {
  let url: URL;
  try {
    url = new URL(redirectTo);
  } catch {
    throw new T3CodeError("unexpected", "T3 Code sent an answer dohc could not read.");
  }
  const issuer = url.searchParams.get("iss");
  const code = url.searchParams.get("code");
  if (
    `${url.origin}${url.pathname}` !== expected.uri ||
    url.searchParams.get("state") !== expected.state ||
    (issuer !== null && issuer !== expected.issuer) ||
    code === null ||
    code === ""
  )
    throw new T3CodeError("cannot-allow-here", "T3 Code did not take dohc's own sign-in code.");
  return code;
}

/**
 * Signs dohc in to T3 Code. Without `approve`, `open` shows the person T3
 * Code's own page, where they allow or decline. With `approve`, the person
 * already said yes in dohc: dohc makes a sign-in code and approves its own
 * request with it, for `approve.access` and no more, and no page opens.
 * Resolves with the sign-in T3 Code issued. Rejects with "not-allowed" when
 * the person declines, cancels, or does not answer in time, and with
 * "cannot-allow-here" when dohc's own code could not be made or was not taken.
 * Cancelling or running out of time stops every step, whichever one is going.
 */
export async function signInToT3Code(input: {
  origin: string;
  open(url: string): void | Promise<void>;
  approve?: {
    access: T3CodeAccess;
    /** Makes one short-lived code that can approve a sign-in with this access. */
    code(signal: AbortSignal): Promise<string>;
  };
  signal?: AbortSignal;
  fetch?: Fetch;
  nowMs?: () => number;
  timeoutMs?: number;
}): Promise<T3CodeSignIn> {
  const origin = t3CodeOriginOnThisComputer(input.origin);
  if (origin === null)
    throw new T3CodeError("not-this-computer", "T3 Code's server is not on this computer.");
  const fetcher = input.fetch ?? fetch;
  const stop = new AbortController();
  const stopped = new Promise<never>((_, reject) =>
    stop.signal.addEventListener("abort", () => reject(stop.signal.reason as Error), {
      once: true,
    }),
  );
  stopped.catch(() => undefined);
  const timer = setTimeout(
    () => stop.abort(new T3CodeError("not-allowed", "Nobody allowed dohc in T3 Code in time.")),
    input.timeoutMs ?? T3_CODE_ALLOW_TIMEOUT_MS,
  );
  const cancel = () =>
    stop.abort(new T3CodeError("not-allowed", "The sign-in to T3 Code was cancelled."));
  input.signal?.addEventListener("abort", cancel, { once: true });
  if (input.signal?.aborted) cancel();
  let redirect: Redirect | null = null;
  try {
    const found = await answerOf(fetcher, `${origin}/.well-known/oauth-authorization-server`, {
      signal: stop.signal,
    });
    if (!found.ok)
      await refuse(
        found,
        new T3CodeError("refused", "This T3 Code does not offer a sign-in to other programs."),
      );
    const metadata = shaped(SignInMetadata, await jsonOf(found));
    // Every address the sign-in uses must be T3 Code's own, so nothing dohc sends leaves this computer.
    const endpoints = [
      metadata.issuer,
      metadata.authorization_endpoint,
      metadata.token_endpoint,
      metadata.registration_endpoint,
    ];
    if (
      endpoints.some((endpoint) => {
        try {
          return new URL(endpoint).origin !== origin;
        } catch {
          return true;
        }
      })
    ) {
      throw new T3CodeError("not-this-computer", "T3 Code's sign-in is not on this computer.");
    }
    const verifier = base64Url(randomBytes(32));
    const state = base64Url(randomBytes(16));
    const resource = `${origin}/mcp`;
    redirect = await listenForRedirect({ state, issuer: metadata.issuer });
    const registered = await answerOf(fetcher, metadata.registration_endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "dohc",
        redirect_uris: [redirect.uri],
        token_endpoint_auth_method: "none",
      }),
      signal: stop.signal,
    });
    if (!registered.ok)
      await refuse(
        registered,
        new T3CodeError("refused", "T3 Code did not take dohc's sign-in request."),
      );
    const client = shaped(RegisteredClient, await jsonOf(registered));
    const authorization = {
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: redirect.uri,
      code_challenge: base64Url(createHash("sha256").update(verifier).digest()),
      code_challenge_method: "S256",
      state,
      resource,
    };
    let code: string;
    if (input.approve) {
      // The page's own call, made by dohc: this request, approved with a code
      // that carries what the access needs. T3 Code uses the code up.
      const made = await Promise.race([input.approve.code(stop.signal), stopped]);
      const decided = await answerOf(
        fetcher,
        new URL("decision", metadata.authorization_endpoint).href,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            authorization,
            decision: { _tag: "pairing-code", access: input.approve.access, code: made },
          }),
          signal: stop.signal,
        },
      );
      if (!decided.ok)
        await refuse(
          decided,
          new T3CodeError("cannot-allow-here", "T3 Code did not take dohc's own sign-in code."),
        );
      code = codeFromRedirect(shaped(Decided, await jsonOf(decided)).redirectTo, {
        uri: redirect.uri,
        state,
        issuer: metadata.issuer,
      });
    } else {
      const authorize = new URL(metadata.authorization_endpoint);
      for (const [name, value] of Object.entries(authorization))
        authorize.searchParams.set(name, value);
      await Promise.race([Promise.resolve(input.open(authorize.href)), stopped]);
      code = await Promise.race([redirect.code, stopped]);
    }
    const issued = await answerOf(fetcher, metadata.token_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirect.uri,
        client_id: client.client_id,
        code_verifier: verifier,
        resource,
      }).toString(),
      signal: stop.signal,
    });
    if (!issued.ok)
      await refuse(issued, new T3CodeError("not-allowed", "T3 Code did not issue dohc a sign-in."));
    const token = shaped(IssuedToken, await jsonOf(issued));
    // A sign-in the person cancelled is not kept, even when T3 Code issued it in time.
    if (stop.signal.aborted) throw stop.signal.reason as Error;
    return {
      origin,
      token: token.access_token,
      expiresAtMs: (input.nowMs ?? Date.now)() + token.expires_in * 1000,
      access: input.approve?.access ?? null,
    };
  } catch (error) {
    // Whatever failed after the person cancelled or time ran out, that is the reason.
    if (stop.signal.aborted) throw stop.signal.reason as Error;
    throw error;
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener("abort", cancel);
    redirect?.close();
  }
}

export interface T3CodeSession {
  call(tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
  /** Ends the session on T3 Code's side. */
  close(): Promise<void>;
}

const Envelope = z.object({
  id: z.union([z.string(), z.number()]).optional(),
  result: z.unknown().optional(),
  error: z.object({ message: z.string().optional() }).optional(),
});
const Initialized = z.object({ protocolVersion: z.string() });
const ToolResult = z.object({
  isError: z.boolean().optional(),
  structuredContent: z.unknown().optional(),
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })).optional(),
});

// T3 Code answers a request with JSON or with an event stream that carries
// JSON. An event's data can span lines; a blank line ends the event.
async function payloadsOf(response: Response): Promise<unknown[]> {
  const text = await response.text();
  try {
    if ((response.headers.get("content-type") ?? "").includes("text/event-stream")) {
      return text
        .split(/\r?\n\r?\n/u)
        .map((event) =>
          event
            .split(/\r?\n/u)
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).replace(/^ /u, ""))
            .join("\n"),
        )
        .filter((data) => data !== "")
        .map((data) => JSON.parse(data) as unknown);
    }
    if (text.trim() === "") return [];
    const parsed = JSON.parse(text) as unknown;
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    throw new T3CodeError("unexpected", "T3 Code sent an answer dohc could not read.");
  }
}

/**
 * Opens one session with T3 Code's thread tools. The token goes only to the
 * address it was issued at, which must be on this computer. A sign-in issued
 * at another address is refused, so the person signs in again.
 */
export async function openT3CodeSession(input: {
  origin: string;
  signIn: T3CodeSignIn;
  fetch?: Fetch;
}): Promise<T3CodeSession> {
  const origin = t3CodeOriginOnThisComputer(input.origin);
  if (origin === null)
    throw new T3CodeError("not-this-computer", "T3 Code's server is not on this computer.");
  if (input.signIn.origin !== origin)
    throw new T3CodeError(
      "not-allowed",
      "T3 Code moved to another address. Allow dohc in T3 Code again.",
    );
  const fetcher = input.fetch ?? fetch;
  const endpoint = `${origin}/mcp`;
  let sessionId: string | null = null;
  let protocolVersion: string | null = null;
  let nextId = 0;
  const headers = (): Record<string, string> => ({
    accept: "application/json, text/event-stream",
    authorization: `Bearer ${input.signIn.token}`,
    ...(sessionId === null ? {} : { "mcp-session-id": sessionId }),
    ...(protocolVersion === null ? {} : { "mcp-protocol-version": protocolVersion }),
  });
  const send = async (
    message: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown[]> => {
    const response = await answerOf(fetcher, endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers() },
      body: JSON.stringify(message),
      signal: signal ?? null,
    });
    sessionId = response.headers.get("mcp-session-id") ?? sessionId;
    if (response.status === 401 || response.status === 403)
      await refuse(response, new T3CodeError("not-allowed", "dohc is not allowed in T3 Code."));
    if (!response.ok)
      await refuse(response, new T3CodeError("refused", `T3 Code answered ${response.status}.`));
    return payloadsOf(response);
  };
  const request = async (
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> => {
    const id = `dohc-${nextId++}`;
    const answers = (await send({ jsonrpc: "2.0", id, method, params }, signal)).map((payload) =>
      Envelope.safeParse(payload),
    );
    const answer = answers.find((entry) => entry.success && entry.data.id === id);
    if (!answer?.success)
      throw new T3CodeError("unexpected", "T3 Code sent an answer dohc could not read.");
    if (answer.data.error !== undefined)
      throw new T3CodeError("refused", answer.data.error.message ?? "T3 Code refused the call.");
    return answer.data.result;
  };
  const close = async (): Promise<void> => {
    if (sessionId === null) return;
    await answerOf(fetcher, endpoint, { method: "DELETE", headers: headers() }).then(
      (response) => response.body?.cancel(),
      () => undefined,
    );
    sessionId = null;
  };
  try {
    protocolVersion = shaped(
      Initialized,
      await request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "dohc", version: "0.0.0" },
      }),
    ).protocolVersion;
    await send({ jsonrpc: "2.0", method: "notifications/initialized" });
  } catch (error) {
    // A session T3 Code opened before the handshake failed is ended, not left behind.
    await close();
    throw error;
  }
  return {
    async call(tool, args, signal) {
      const result = shaped(
        ToolResult,
        await request("tools/call", { name: tool, arguments: args }, signal),
      );
      if (result.isError) {
        const words = result.content?.find((block) => block.text)?.text;
        // T3 Code's words for a thread that runs with more than this client may.
        if (words && /runtime_mode_escalation_denied|broader than parent mode/u.test(words))
          throw new T3CodeError(
            "needs-more-access",
            "This thread runs with more access than dohc has in T3 Code. Allow dohc again, and pick the thread's mode on T3 Code's page.",
          );
        // T3 Code's words for a run the thread does not have.
        if (words && /run_not_found|does not belong to thread/u.test(words))
          throw new T3CodeError("run-gone", "T3 Code has no such run in this thread.");
        // T3 Code's words for a thread it no longer has.
        if (words && /thread_not_found|is no longer available/u.test(words))
          throw new T3CodeError("thread-gone", "This thread is no longer in T3 Code.");
        // T3 Code's words for a question that takes no answer. They are read
        // whole: the words that tell follow a request id of any length.
        if (words && tool === "t3_pending_request") {
          if (/already answered|Runtime request \S+ is resolved/u.test(words))
            throw new T3CodeError("question-answered", "This question was already answered.");
          if (
            /no longer pending|pending user-input request was not found|Runtime request \S+ (?:was not found|is \w+)/u.test(
              words,
            )
          )
            throw new T3CodeError(
              "question-closed",
              "This question no longer waits for an answer.",
            );
        }
        // T3 Code's own words reach Notices, so they are kept short.
        throw new T3CodeError("refused", words?.slice(0, 300) ?? "T3 Code refused the call.");
      }
      return result.structuredContent;
    },
    close,
  };
}

export interface T3CodeProject {
  id: string;
  title: string;
}

const ProjectPage = z.object({
  projects: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      archivedAt: z.string().nullable().optional(),
      deletedAt: z.string().nullable().optional(),
    }),
  ),
  nextCursor: z.number().nullable(),
});

// A person has tens of projects, not thousands. The cap ends a list that never does.
const MAX_PROJECT_PAGES = 20;

/** The person's projects in T3 Code, without the archived and deleted ones. */
export async function listT3CodeProjects(session: T3CodeSession): Promise<T3CodeProject[]> {
  const projects: T3CodeProject[] = [];
  let cursor: number | null = 0;
  for (let page = 0; cursor !== null && page < MAX_PROJECT_PAGES; page += 1) {
    const got: z.infer<typeof ProjectPage> = shaped(
      ProjectPage,
      await session.call("t3_project_list", { cursor, limit: 100 }),
    );
    for (const project of got.projects) {
      if (!project.archivedAt && !project.deletedAt)
        projects.push({ id: project.id, title: project.title });
    }
    cursor = got.nextCursor;
  }
  return projects;
}

export interface T3CodeThread {
  id: string;
  projectId: string;
  title: string;
  /** T3 Code's word for the thread's newest run, such as "running" or "completed". */
  status: string | null;
  updatedAt: string;
}

const ThreadPage = z.object({
  threads: z.array(
    z.object({
      threadId: z.string(),
      projectId: z.string(),
      title: z.string(),
      status: z.string().nullable(),
      updatedAt: z.string(),
    }),
  ),
  nextCursor: z.number().nullable(),
});

/** One page of a project's threads, newest first. A person can hold thousands, so the caller pages and searches by title. */
export async function listT3CodeThreads(
  session: T3CodeSession,
  input: { projectId: string; titleContains?: string; cursor?: number },
): Promise<{ threads: T3CodeThread[]; nextCursor: number | null }> {
  const page = shaped(
    ThreadPage,
    await session.call("t3_thread_list", {
      projectId: input.projectId,
      limit: 50,
      includeSubagents: false,
      settled: false,
      ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
      ...(input.titleContains ? { titleContains: input.titleContains } : {}),
    }),
  );
  return {
    threads: page.threads.map((thread) => ({
      id: thread.threadId,
      projectId: thread.projectId,
      title: thread.title,
      status: thread.status,
      updatedAt: thread.updatedAt,
    })),
    nextCursor: page.nextCursor,
  };
}

export interface T3CodeProvider {
  instanceId: string;
  name: string;
  models: Array<{ id: string; name: string; effort?: { id: string; values: string[] } }>;
}

const Capabilities = z.object({
  providers: z.array(
    z.object({
      providerInstanceId: z.string().min(1),
      displayName: z.string().nullable(),
      models: z.array(
        z.object({
          id: z.string().min(1),
          label: z.string().nullish(),
          options: z
            .array(
              z.object({ id: z.string(), values: z.array(z.union([z.string(), z.boolean()])) }),
            )
            .nullish(),
        }),
      ),
      constraints: z.array(z.string()),
    }),
  ),
});

/** The providers that can run a new thread, each with T3 Code's short list of its models. */
export async function listT3CodeModels(session: T3CodeSession): Promise<T3CodeProvider[]> {
  const { providers } = shaped(Capabilities, await session.call("orchestrator_capabilities", {}));
  return providers
    .filter((provider) => provider.constraints.length === 0 && provider.models.length > 0)
    .map((provider) => ({
      instanceId: provider.providerInstanceId,
      name: provider.displayName?.trim() || provider.providerInstanceId,
      models: provider.models.map((model) => {
        const effort = model.options?.find((o) =>
          ["effort", "reasoningEffort", "reasoning_effort", "thought_level"].includes(o.id),
        );
        const values = effort?.values.filter((v) => typeof v === "string");
        return {
          ...(effort && values?.length ? { effort: { id: effort.id, values } } : {}),
          id: model.id,
          name: model.label?.trim() || model.id,
        };
      }),
    }));
}

const Launched = z.object({ threadId: z.string() });

export async function startT3CodeThread(
  session: T3CodeSession,
  input: {
    projectId: string;
    title: string;
    requestId: string;
    model?: { instanceId: string; model: string; options?: Record<string, string> };
    message?: string;
  },
): Promise<{ id: string }> {
  const launched = shaped(
    Launched,
    await session.call("t3_thread_launch", {
      projectId: input.projectId,
      title: input.title,
      generateTitle: false,
      ...(input.message ? { message: input.message } : {}),
      clientRequestId: input.requestId,
      ...(input.model ? { modelSelection: input.model } : {}),
    }),
  );
  return { id: launched.threadId };
}

const Sent = z.object({ runId: z.string().nullable().optional() });

/**
 * Gives a thread one message. "line" puts it behind the thread's current
 * work; "steer" hands it over during that work, or starts the thread when it
 * has none. `forwardId` names this message for its whole life, so sending it
 * again cannot give it twice.
 */
export async function sendToT3CodeThread(
  session: T3CodeSession,
  input: { threadId: string; message: string; how: "line" | "steer"; forwardId: string },
): Promise<{ runId: string | null }> {
  const sent = shaped(
    Sent,
    await session.call("t3_thread_send", {
      threadId: input.threadId,
      message: input.message,
      // T3 Code refuses "steer" for a thread with no turn going; "auto" steers or starts one.
      mode: input.how === "steer" ? "auto" : "queue",
      clientRequestId: input.forwardId,
    }),
  );
  return { runId: sent.runId ?? null };
}

const Environment = z.object({ environmentId: z.string() });
// What an id may hold where dohc writes it into a link the system opens.
// Delegated ids contain literal percent escapes. T3 Code decodes one URL
// segment before matching the original id, including its percent signs.
const linkPart = (value: string) =>
  /^[A-Za-z0-9%._:~-]{1,512}$/u.test(value) && value !== "." && value !== "..";

/**
 * The link that opens a thread in T3 Code's own window. T3 Code names this
 * computer's part of the link at an address anyone on the computer may read.
 * dohc builds the link from that and the thread's id, and puts in it nothing
 * a link could act on.
 */
export async function t3CodeThreadLink(input: {
  origin: string;
  threadId: string;
  fetch?: Fetch;
}): Promise<string> {
  const origin = t3CodeOriginOnThisComputer(input.origin);
  if (origin === null)
    throw new T3CodeError("not-this-computer", "T3 Code's server is not on this computer.");
  const response = await answerOf(input.fetch ?? fetch, `${origin}/.well-known/t3/environment`);
  if (!response.ok)
    await refuse(response, new T3CodeError("refused", `T3 Code answered ${response.status}.`));
  const { environmentId } = shaped(Environment, await jsonOf(response));
  if (!linkPart(environmentId) || !linkPart(input.threadId))
    throw new T3CodeError("unexpected", "dohc cannot write a link to this thread.");
  return `t3code://threads/${encodeURIComponent(environmentId)}/${encodeURIComponent(input.threadId)}`;
}

export interface T3CodeThreadState {
  title: string;
  working: boolean;
  /** The run that is going now. It may be older than every run in `runs`. */
  activeRunId: string | null;
  /** Something waits on the person in T3 Code: a question, an approval, a private box, or another request. */
  waitingOnPerson: boolean;
  /**
   * The thread's question that waits on the person, by T3 Code's id for it,
   * when questions are all that wait there. Null when nothing waits, and
   * when anything else waits too, such as an approval. T3 Code does not say
   * which of a thread's runs asked a question, so this is the thread's
   * question, and may come from earlier work than the run dohc follows.
   */
  questionId: string | null;
  /** T3 Code's id for the oldest approval, private box or question that waits, where its newest activity names one. */
  waitingItemId?: string;
  /** T3 Code's id for the private box that waits in the run going now, where the newest activity shows one. */
  privateBox?: string;
  /** A private box may wait in the run going now behind the newest activity, which shows none. */
  mayHideBox?: boolean;
  /** The thread was archived or settled, so it takes no more work. */
  closed: boolean;
  /** The thread's newest runs, newest first, as many as T3 Code gives at once. */
  runs: T3CodeRun[];
}

/** One piece of work in a thread, such as the work a message started. */
export interface T3CodeRun {
  id: string;
  /** Behind other work, going now, or over, whatever way it ended. */
  state: "in-line" | "working" | "ended";
  /** When T3 Code took it, when it started, and when it ended, where it has. */
  requestedAtMs: number;
  startedAtMs: number | null;
  endedAtMs: number | null;
}

// T3 Code gives at most this many runs with one read.
const RUNS_READ = 50;
const time = z
  .string()
  .transform((text) => Date.parse(text))
  .refine((ms) => !Number.isNaN(ms));
const ThreadRead = z.object({
  thread: z.object({
    title: z.string(),
    activeRunId: z.string().nullable(),
    pendingRequestCount: z.number(),
    archived: z.boolean(),
    settled: z.boolean(),
  }),
  recentRuns: z.array(
    z.object({
      runId: z.string(),
      status: z.string(),
      requestedAt: time,
      startedAt: time.nullable(),
      completedAt: time.nullable(),
    }),
  ),
  // The thread's newest activity, read only for what waits on the person.
  items: z.array(
    z.object({
      itemId: z.string().nullish(),
      type: z.string(),
      status: z.string(),
      runId: z.string().nullable(),
    }),
  ),
  // Given only when the thread has older activity than this.
  earlierPosition: z.number().nullish(),
});

// How much of a thread's newest activity dohc reads for a private box. The
// agent's run waits on the box, so little comes after it, unless the run does
// other work beside it.
const ACTIVITY_READ = 20;

// What waits on the person among a thread's activity.
const ASKS = ["secret_request", "approval_request", "user_input_request"];

// T3 Code's words for a run that is over, whatever way it ended.
const ENDED = ["completed", "interrupted", "failed", "cancelled", "rolled_back"];
const RunStatus = z.object({ status: z.string(), timedOut: z.boolean() });

/**
 * Where one run stands, asked by its id. T3 Code lists only a thread's newest
 * runs with the thread, so a run it no longer lists is asked for here. A run
 * the thread does not have is over.
 *
 * When T3 Code restarts in the middle of a run, it ends that run and continues
 * the work in another. Its answer here follows the run to the one that
 * continues it, which a thread's list of runs does not.
 */
export async function readT3CodeRun(
  session: T3CodeSession,
  input: { threadId: string; runId: string },
  signal?: AbortSignal,
): Promise<T3CodeRun["state"]> {
  try {
    // T3 Code's wait answers at once with the run's status when given no time to wait.
    const { status, timedOut } = shaped(
      RunStatus,
      await session.call("t3_thread_wait", { ...input, timeoutMs: 1 }, signal),
    );
    if (status === "queued") return "in-line";
    // A run that ended and still timed out waits for T3 Code to continue it after a restart.
    return ENDED.includes(status) && !timedOut ? "ended" : "working";
  } catch (error) {
    if (error instanceof T3CodeError && error.problem === "run-gone") return "ended";
    throw error;
  }
}

/** One question an agent asks the person in T3 Code's own question box. */
export interface T3CodeQuestion {
  id: string;
  header: string;
  question: string;
  /** The choices T3 Code offers. `value` is what an answer carries for one. */
  options: Array<{ label: string; description: string; value: string }>;
  multiSelect: boolean;
  /** The person may write an answer of their own. */
  allowCustomAnswer: boolean;
  required: boolean;
}

/** A question box: one request, with the questions it asks together. */
export type T3CodeQuestionBox =
  | { status: "open"; requestId: string; questions: T3CodeQuestion[] }
  // Someone answered it, in T3 Code or in dohc.
  | { status: "already-answered" }
  // It no longer waits for an answer: its work ended, or T3 Code withdrew it.
  | { status: "closed" };

/** What the person answers, by question id: their own text, or the values of the options they picked. */
export type T3CodeAnswers = Record<string, string | string[]>;

// The limits of what dohc shows from a question box. A box past them is one
// the person answers in T3 Code.
const MAX_ID_CHARS = 512;
const MAX_BOX_CHARS = 200_000;
const QuestionIds = z.object({ requestIds: z.array(z.string().min(1)) });
const QuestionRead = z.object({
  requestId: z.string().min(1).max(MAX_ID_CHARS),
  questions: z
    .array(
      z.object({
        // Some providers name a question by its own words, so its id may be as
        // long. The answers travel as a record keyed by this id, and a record
        // cannot carry the key "__proto__", so a box with that id is not shown.
        id: z
          .string()
          .min(1)
          .max(20_000)
          .refine((id) => id !== "__proto__"),
        header: z.string().max(500),
        question: z.string().max(20_000),
        options: z
          .array(
            z.object({
              label: z.string().max(2_000),
              description: z.string().max(10_000),
              value: z.string().max(2_000).optional(),
            }),
          )
          .max(50),
        multiSelect: z.boolean().optional(),
        allowCustomAnswer: z.boolean().optional(),
        required: z.boolean().optional(),
      }),
    )
    .min(1)
    .max(20),
});

// A question that no longer takes an answer. T3 Code refuses a read and an
// answer the same way.
function closedQuestion(error: unknown): "already-answered" | "closed" | null {
  if (!(error instanceof T3CodeError)) return null;
  if (error.problem === "question-answered") return "already-answered";
  return error.problem === "question-closed" ? "closed" : null;
}

/** T3 Code's ids for the questions that wait on the person in a thread. */
async function listT3CodeQuestions(
  session: T3CodeSession,
  threadId: string,
  signal?: AbortSignal,
): Promise<string[]> {
  try {
    return shaped(
      QuestionIds,
      await session.call("t3_pending_request", { action: "list", threadId }, signal),
    ).requestIds;
  } catch (error) {
    // A T3 Code that refuses to list questions still says what the thread is doing.
    if (error instanceof T3CodeError && error.problem === "refused") return [];
    throw error;
  }
}

/** The question box that waits on the person in a thread. dohc keeps no copy of it. */
export async function readT3CodeQuestion(
  session: T3CodeSession,
  input: { threadId: string; requestId: string },
): Promise<T3CodeQuestionBox> {
  try {
    const answer = await session.call("t3_pending_request", { action: "read", ...input });
    // A box too large to lay out at once is one the person answers in T3 Code.
    if (JSON.stringify(answer ?? null).length > MAX_BOX_CHARS)
      throw new T3CodeError("unexpected", "This question is too long for dohc to show.");
    const box = shaped(QuestionRead, answer);
    return {
      status: "open",
      requestId: box.requestId,
      questions: box.questions.map((question) => ({
        id: question.id,
        header: question.header,
        question: question.question,
        options: question.options.map((option) => ({
          label: option.label,
          description: option.description,
          value: option.value ?? option.label,
        })),
        multiSelect: question.multiSelect === true,
        // T3 Code takes the person's own text unless the question says not to,
        // and wants an answer unless the question says it may go without.
        allowCustomAnswer: question.allowCustomAnswer !== false,
        required: question.required !== false,
      })),
    };
  } catch (error) {
    const status = closedQuestion(error);
    if (status === null) throw error;
    return { status };
  }
}

/** What became of an answer. A question that is `closed` can come back, as when an approval hid it. */
export type T3CodeAnswered = "answered" | "already-answered" | "closed";

/**
 * Answers a thread's question box. T3 Code lets this call answer a question
 * and never an approval. The first answer wins: one that comes second, from
 * here or from T3 Code, is told so.
 */
export async function answerT3CodeQuestion(
  session: T3CodeSession,
  input: { threadId: string; requestId: string; answers: T3CodeAnswers },
): Promise<T3CodeAnswered> {
  try {
    await session.call("t3_pending_request", { action: "respond", ...input });
    return "answered";
  } catch (error) {
    const status = closedQuestion(error);
    if (status === null) throw error;
    return status;
  }
}

/** What a thread is doing now. */
export async function readT3CodeThread(
  session: T3CodeSession,
  threadId: string,
  signal?: AbortSignal,
): Promise<T3CodeThreadState> {
  const { thread, recentRuns, items, earlierPosition } = shaped(
    ThreadRead,
    await session.call(
      "t3_thread_read",
      {
        threadId,
        // Activity holds the private box an agent opens for a key or password,
        // which T3 Code does not count among the requests that wait. A position
        // past the end reads the newest items.
        view: "activity",
        beforePosition: Number.MAX_SAFE_INTEGER,
        limit: ACTIVITY_READ,
        maxCharsPerItem: 1,
        runLimit: RUNS_READ,
      },
      signal,
    ),
  );
  // Only the person can fill the box, and only in T3 Code.
  const privateBox =
    thread.activeRunId === null
      ? undefined
      : items.find(
          (item) =>
            item.type === "secret_request" &&
            item.status === "waiting" &&
            item.runId === thread.activeRunId,
        );
  const privateBoxWaits = privateBox !== undefined;
  // T3 Code counts every request that waits on the person together. Only its
  // list of questions tells a question from an approval. A question is given
  // only when every request that waits is one: beside an approval or a
  // private box, an answer here would leave the thread waiting, on something
  // the chat cannot show.
  const questions =
    thread.pendingRequestCount > 0 && !privateBoxWaits
      ? await listT3CodeQuestions(session, threadId, signal)
      : [];
  const first = questions[0];
  const questionId =
    first !== undefined &&
    questions.length === thread.pendingRequestCount &&
    first.length <= MAX_ID_CHARS
      ? first
      : null;
  const waiting = items.filter((item) => item.status === "waiting");
  const waitingItemId = (
    waiting.find(
      (item) =>
        ASKS.includes(item.type) &&
        (thread.activeRunId === null || item.runId === thread.activeRunId),
    ) ??
    // A card that asks to link something can outlive its run, and keeps this
    // status after the thread went on without it. The newest item is last.
    waiting.findLast((item) => item.type === "link_request")
  )?.itemId;
  return {
    title: thread.title,
    working: thread.activeRunId !== null,
    activeRunId: thread.activeRunId,
    waitingOnPerson: thread.pendingRequestCount > 0 || privateBoxWaits,
    questionId,
    ...(waitingItemId ? { waitingItemId } : {}),
    ...(privateBox && { privateBox: privateBox.itemId ?? "" }),
    mayHideBox: thread.activeRunId !== null && !privateBox && earlierPosition != null,
    closed: thread.archived || thread.settled,
    runs: recentRuns.map((run) => ({
      id: run.runId,
      // A status dohc does not know is over only once T3 Code gives it an end.
      state:
        run.status === "queued"
          ? "in-line"
          : run.completedAt === null && !ENDED.includes(run.status)
            ? "working"
            : "ended",
      requestedAtMs: run.requestedAt,
      startedAtMs: run.startedAt,
      endedAtMs: run.completedAt,
    })),
  };
}

// One short window on the conversation. Never read tool output or a private box
// as a message, and do not persist the transcript on the dohc side.
const CanvasMessages = z.object({
  thread: z.object({
    threadId: z.string(),
    title: z.string(),
    projectId: z.string(),
    model: z.string(),
    status: z.string(),
    readOnly: z.boolean().nullish(),
    archived: z.boolean(),
    settled: z.boolean(),
    parentThreadId: z.string().nullish(),
    relationshipToParent: z.string().nullish(),
    activeRunId: z.string().nullish(),
    pendingRequestCount: z.number(),
    waitingForInput: z.boolean().nullish(),
  }),
  recentRuns: z.array(z.object({ status: z.string(), completedAt: time.nullable() })),
  items: z.array(
    z.object({
      itemId: z.string(),
      position: z.number(),
      createdBy: z.string().nullable(),
      text: z.string().nullable(),
      textTruncated: z.boolean(),
    }),
  ),
});
export async function canvasConversation(
  session: T3CodeSession,
  threadId: string,
  signal?: AbortSignal,
) {
  const { thread, recentRuns, items } = shaped(
    CanvasMessages,
    await session.call(
      "t3_thread_read",
      {
        threadId,
        view: "messages",
        limit: 10,
        maxCharsPerItem: 3000,
        // A finished run can already have others waiting behind it.
        runLimit: 10,
      },
      signal,
    ),
  );
  if (thread.threadId !== threadId)
    throw new T3CodeError("unexpected", "T3 Code returned another thread.");
  const messages = items
    .sort((a, b) => a.position - b.position)
    .flatMap((item) => {
      const author = item.createdBy;
      if ((author !== "agent" && author !== "user") || !item.text) return [];
      return [
        {
          id: item.itemId,
          author: author as "agent" | "user",
          text: item.text,
          truncated: item.textTruncated,
        },
      ];
    });
  const finishedAtMs = recentRuns.flatMap((run) =>
    run.status === "completed" && run.completedAt !== null ? [run.completedAt] : [],
  );
  return { thread, messages, finishedAtMs };
}
const ChildPage = z.object({
  threads: z.array(
    z.object({
      threadId: z.string(),
      title: z.string(),
      parentThreadId: z.string().nullish(),
      relationshipToParent: z.string().nullish(),
      status: z.string(),
      waitingForInput: z.boolean().nullish(),
    }),
  ),
  nextCursor: z.number().nullable(),
});
// T3 lists newest first. One page for the whole group rather than polling each worker.
export async function canvasChildren(
  session: T3CodeSession,
  projectId: string,
  parent: string,
  signal?: AbortSignal,
) {
  const page = shaped(
    ChildPage,
    await session.call(
      "t3_thread_list",
      {
        projectId,
        includeSubagents: true,
        limit: 100,
        settled: false,
      },
      signal,
    ),
  );
  return {
    children: page.threads
      .filter((t) => t.parentThreadId === parent && t.relationshipToParent === "subagent")
      .map((t) => ({
        id: t.threadId,
        title: t.title,
        status: t.status,
        waiting: t.waitingForInput === true || t.status === "waiting",
      })),
    more: page.nextCursor !== null,
  };
}

const ActivityPage = z.object({
  threads: z.array(
    z.object({
      threadId: z.string(),
      parentThreadId: z.string().nullish(),
      relationshipToParent: z.string().nullish(),
      status: z.string(),
      latestRunId: z.string().nullish(),
      waitingForInput: z.boolean().nullish(),
      updatedAt: time,
    }),
  ),
  nextCursor: z.number().nullable(),
});
export interface T3CodeThreadActivity {
  threadId: string;
  // The thread this one is a subagent of, or null.
  subagentOf: string | null;
  status: string;
  runId: string | null;
  // Whether it waits on the person. Null from a T3 Code that does not say.
  waiting: boolean | null;
  updatedAtMs: number;
}
const AT_WORK_OR_WAITING = ["preparing", "starting", "running", "waiting"];
/**
 * One page of what threads are doing, newest activity first: a project's, or
 * with a null project every thread that isn't settled. `open` gives only those
 * at work. No titles leave this call.
 */
export async function listT3CodeThreadActivity(
  session: T3CodeSession,
  input: { cursor?: number } & (
    | { projectId: string; open: boolean }
    | { projectId: null; open?: boolean }
  ),
  signal?: AbortSignal,
): Promise<{ threads: T3CodeThreadActivity[]; nextCursor: number | null }> {
  const page = shaped(
    ActivityPage,
    await session.call(
      "t3_thread_list",
      {
        ...(input.projectId === null
          ? { allProjects: true, settled: false }
          : { projectId: input.projectId }),
        includeSubagents: true,
        limit: input.projectId === null || input.open ? 100 : 25,
        ...(input.open ? { statuses: AT_WORK_OR_WAITING } : {}),
        ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
      },
      signal,
    ),
  );
  return {
    threads: page.threads.map((thread) => ({
      threadId: thread.threadId,
      subagentOf:
        thread.relationshipToParent === "subagent" ? (thread.parentThreadId ?? null) : null,
      status: thread.status,
      runId: thread.latestRunId ?? null,
      waiting: thread.waitingForInput ?? null,
      updatedAtMs: thread.updatedAt,
    })),
    nextCursor: page.nextCursor,
  };
}

const LookRead = z.object({
  thread: z.object({
    threadId: z.string(),
    projectId: z.string(),
    parentThreadId: z.string().nullish(),
    relationshipToParent: z.string().nullish(),
    status: z.string(),
    waitingForInput: z.boolean().nullish(),
  }),
  recentRuns: z.array(z.object({ runId: z.string(), completedAt: time.nullable() })),
});
export interface T3CodeThreadLook extends Omit<T3CodeThreadActivity, "updatedAtMs"> {
  projectId: string;
  /** When its newest run ended, or null while that one is open. */
  endedAtMs: number | null;
}
/** Where one thread belongs and how its newest run stands. Its messages are not asked for. */
export async function lookAtT3CodeThread(
  session: T3CodeSession,
  threadId: string,
  signal?: AbortSignal,
): Promise<T3CodeThreadLook> {
  const { thread, recentRuns } = shaped(
    LookRead,
    await session.call(
      "t3_thread_read",
      // The least T3 Code gives: one character of one message.
      { threadId, view: "messages", limit: 1, maxCharsPerItem: 1, runLimit: 1 },
      signal,
    ),
  );
  if (thread.threadId !== threadId)
    throw new T3CodeError("unexpected", "T3 Code returned another thread.");
  return {
    threadId,
    projectId: thread.projectId,
    subagentOf: thread.relationshipToParent === "subagent" ? (thread.parentThreadId ?? null) : null,
    status: thread.status,
    runId: recentRuns[0]?.runId ?? null,
    waiting: thread.waitingForInput === true,
    endedAtMs: recentRuns[0]?.completedAt ?? null,
  };
}
