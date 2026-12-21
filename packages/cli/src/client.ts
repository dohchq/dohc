import { constants as fsConstants } from "node:fs";
import { access, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createConnection } from "node:net";
import { z } from "zod";
import { DohcCliError } from "./errors";
import {
  CLI_PROTOCOL_VERSION,
  MAX_CLI_REQUEST_BYTES,
  NEXT_UPLOAD_PART,
  UPLOAD_PART_CHARS,
  cliRequestSchema,
  cliVersionMismatch,
  cliTransportResponseSchema,
  declaredWait,
  parseCliResult,
  UNREADABLE_CLI_RESULT,
  type CliRequest,
  type CliRequestWithoutToken,
  type CliResultByVerb,
  type CliUploadHeader,
  type CliVerb,
} from "./protocol";

const TOKEN_FILE = "dohc-cli-token";
const SOCKET_FILE = "dohc-cli.sock";
const ENDPOINT_FILE = "dohc-cli-endpoint";
// The app randomizes the Windows pipe name each boot, so the client cannot
// derive it from the state dir; it reads the name back from the endpoint
// descriptor. That name is not a secret. Any local process can enumerate
// `\\.\pipe\` and can create a name that matches this pattern. The
// authentication gate is the 256-bit token in the token file, which only the
// ACL of the state directory protects. This pattern exists to refuse remote
// endpoints of the `\\host\pipe\...` form, so a rewritten descriptor cannot
// send the token off the machine over SMB.
const PIPE_NAME_RE = /^\\\\\.\\pipe\\dohc-cli-[a-f0-9]{32,}$/u;
const tokenSchema = z.string().regex(/^[a-f0-9]{64}$/);
const responseVersionEnvelopeSchema = z
  .object({ protocolVersion: z.number().int().nonnegative() })
  .passthrough();

interface CliEndpoint {
  stateDir: string;
  socketPath: string;
  tokenPath: string;
}

export interface CliClientOptions {
  signal?: AbortSignal;
  stateDir?: string;
  timeoutMs?: number;
  env?: Readonly<Record<string, string | undefined>>;
  platform?: NodeJS.Platform;
  homeDir?: string;
  transport?: (
    socketPath: string,
    requestLine: string,
    timeoutMs: number | undefined,
  ) => Promise<unknown>;
}

function stateDirCandidates(input: {
  env: Readonly<Record<string, string | undefined>>;
  platform: NodeJS.Platform;
  homeDir: string;
}): string[] {
  const explicit = input.env.DOHC_STATE_DIR ?? input.env.DOHC_TEST_HOME;
  if (explicit) return [resolve(explicit)];
  if (input.platform === "darwin") {
    const applicationSupport = join(input.homeDir, "Library", "Application Support");
    return [
      join(applicationSupport, "dohc"),
      join(applicationSupport, "@dohc", "desktop"),
      join(applicationSupport, "Electron"),
    ];
  }
  if (input.platform === "win32") {
    const appData = input.env.APPDATA;
    // Packaged: userData is %APPDATA%\<productName>. Unpackaged: Electron uses
    // the package name, which is where a developer's app writes its endpoint.
    return appData
      ? [join(appData, "dohc"), join(appData, "@dohc", "desktop"), join(appData, "Electron")]
      : [];
  }
  const configHome = input.env.XDG_CONFIG_HOME ?? join(input.homeDir, ".config");
  return [
    join(configHome, "dohc"),
    join(configHome, "@dohc", "desktop"),
    join(configHome, "Electron"),
  ];
}

// What discovery waits for in a state dir: the unix socket itself, or the
// descriptor naming the Windows pipe.
interface EndpointCandidate {
  stateDir: string;
  descriptorPath: string;
  tokenPath: string;
}

function candidateForStateDir(stateDir: string, platform: NodeJS.Platform): EndpointCandidate {
  return {
    stateDir,
    descriptorPath: join(stateDir, platform === "win32" ? ENDPOINT_FILE : SOCKET_FILE),
    tokenPath: join(stateDir, TOKEN_FILE),
  };
}

function endpointCandidates(
  options: CliClientOptions,
  platform: NodeJS.Platform,
): EndpointCandidate[] {
  if (options.stateDir) {
    return [candidateForStateDir(resolve(options.stateDir), platform)];
  }
  const env = options.env ?? process.env;
  return stateDirCandidates({
    env,
    platform,
    homeDir: options.homeDir ?? homedir(),
  }).map((stateDir) => candidateForStateDir(stateDir, platform));
}

export function cliStateDirs(options: CliClientOptions = {}): string[] {
  return endpointCandidates(options, options.platform ?? process.platform).map(
    (candidate) => candidate.stateDir,
  );
}

async function canRead(path: string): Promise<boolean> {
  try {
    await access(path, fsConstants.R_OK);
    return true;
  } catch {
    return false;
  }
}

async function resolveEndpoint(
  candidate: EndpointCandidate,
  platform: NodeJS.Platform,
): Promise<CliEndpoint | null> {
  if (!(await canRead(candidate.tokenPath))) return null;
  const { stateDir, tokenPath } = candidate;
  if (platform !== "win32") {
    if (!(await canRead(candidate.descriptorPath))) return null;
    return { stateDir, socketPath: candidate.descriptorPath, tokenPath };
  }
  let described: string;
  try {
    described = (await readFile(candidate.descriptorPath, "utf8")).trim();
  } catch {
    return null;
  }
  if (!PIPE_NAME_RE.test(described)) return null;
  return { stateDir, socketPath: described, tokenPath };
}

async function locateCliEndpoint(options: CliClientOptions = {}): Promise<CliEndpoint> {
  const platform = options.platform ?? process.platform;
  const candidates = endpointCandidates(options, platform);
  for (const candidate of candidates) {
    const endpoint = await resolveEndpoint(candidate, platform);
    if (endpoint) return endpoint;
  }
  // No live endpoint. A unix path is still nameable, so hand back the preferred
  // one and let the connection report the failure. A pipe name is not.
  if (platform === "win32") throw new DohcCliError("desktop app not running");
  const fallback =
    candidates[0] ??
    candidateForStateDir(join(options.homeDir ?? homedir(), ".config", "dohc"), platform);
  return {
    stateDir: fallback.stateDir,
    socketPath: fallback.descriptorPath,
    tokenPath: fallback.tokenPath,
  };
}

// A process dohc started for an agent run proves it with the run's secret. A
// malformed one is left out, so the request is no run's.
function runSecretOf(options: CliClientOptions): { runSecret?: string } {
  const secret = (options.env ?? process.env).DOHC_RUN_SECRET;
  return secret !== undefined && /^(?:ask-)?[a-f0-9]{64}$/u.test(secret)
    ? { runSecret: secret }
    : {};
}

// An agent you run proves its id with the secret Settings › Agents gave it.
// It goes only with a request that names an agent.
function agentSecretOf(
  request: { args: { agentId?: string } },
  options: CliClientOptions,
): { agentSecret?: string } {
  const secret = (options.env ?? process.env).DOHC_AGENT_SECRET?.trim();
  return request.args.agentId !== undefined &&
    secret !== undefined &&
    /^[a-f0-9]{64}$/u.test(secret)
    ? { agentSecret: secret }
    : {};
}

async function readToken(path: string): Promise<string> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    throw new DohcCliError("desktop app not running");
  }
  const parsed = tokenSchema.safeParse(text.trim());
  if (!parsed.success) throw new DohcCliError("desktop app not running");
  return parsed.data;
}

// A version change waits up to 30 s for open windows to save before it runs.
const VERSION_CHANGE_VERBS: ReadonlySet<CliVerb> = new Set([
  "versionCreate",
  "versionSwitch",
  "versionMerge",
  "versionUpdate",
  "versionArchive",
  "versionResolve",
]);

// How long the CLI and MCP wait for the desktop's answer to a verb, in
// milliseconds. Undefined waits until it answers.
export function responseWaitMs(verb: CliVerb): number | undefined {
  const wait = declaredWait(verb);
  if (wait === "until-answered") return undefined;
  if (wait !== undefined) return wait;
  if (verb === "accountDelete") return 120_000;
  // Sharing a canvas looks up its lists in this home, sends what sync recorded
  // (up to 10 s), reads the server's incoming webhooks (up to 15 s), then asks
  // the relay once, which gets the 30 s any relay call does. That is 55 s
  // plus the list lookup, so 90 s. Changing a share's level or ending it is
  // one relay call, so it keeps 30 s.
  if (verb === "shareCanvas") return 90_000;
  // The server may take 5 minutes to prepare an earlier store, and dohc waits up to 6.
  if (verb === "saveRecoveryCopy") return 420_000;
  // A paced Access refresh waits up to a minute for the next roster check. A
  // Group made through the relay waits up to 30 s more for it to arrive here.
  if (
    verb === "historyUndo" ||
    verb === "groupCreate" ||
    verb === "accessRefresh" ||
    verb === "dataset" ||
    verb === "appPublication" ||
    verb === "ownerAppResponses" ||
    verb === "browser" ||
    VERSION_CHANGE_VERBS.has(verb)
  )
    return 90_000;
  return 30_000;
}

function waitWords(ms: number): string {
  return ms % 1000 === 0 ? `${ms / 1000} seconds` : `${ms} ms`;
}

function uploadHeader(request: CliRequest) {
  if (request.verb !== "dataset" || request.args.request.action !== "upload") return;
  const { bytesBase64, ...metadata } = request.args.request;
  const empty = {
    ...request,
    args: { ...request.args, request: { ...metadata, bytesBase64: "" } },
  };
  if (Buffer.byteLength(JSON.stringify(empty)) + bytesBase64.length + 1 <= MAX_CLI_REQUEST_BYTES)
    return;
  const header: CliUploadHeader = {
    ...request,
    args: { ...request.args, request: metadata },
    base64Length: bytesBase64.length,
  };
  return { header, bytesBase64 };
}

function readResponseLine(
  request: CliRequest,
  socketPath: string,
  timeoutMs: number | undefined,
  signal?: AbortSignal,
): Promise<unknown> {
  const { verb } = request;
  const upload = verb === "dataset" && request.args.request.action === "upload";
  const retry = "The upload may still be finishing. Retry with the same idempotencyKey.";
  const cancelled = upload
    ? "Upload cancelled. Retry with the same idempotencyKey."
    : verb === "browser"
      ? "Browser action cancelled."
      : "Chat wait cancelled.";
  return new Promise((resolveResponse, rejectResponse) => {
    if (signal?.aborted) {
      rejectResponse(new DohcCliError(cancelled));
      return;
    }
    const parts = uploadHeader(request);
    let sent = 0;
    let connected = false;
    const socket = createConnection(socketPath);
    let settled = false;
    const chunks: string[] = [];
    const rejectOnce = (error: DohcCliError): void => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", abort);
      socket.destroy();
      rejectResponse(error);
    };
    const abort = () => rejectOnce(new DohcCliError(cancelled));
    signal?.addEventListener("abort", abort, { once: true });
    socket.setEncoding("utf8");
    if (timeoutMs !== undefined) socket.setTimeout(timeoutMs);
    socket.once("connect", () => {
      connected = true;
      socket.write(`${JSON.stringify(parts?.header ?? request)}\n`);
    });
    socket.on("data", (chunk: string) => {
      if (settled) return;
      const newline = chunk.indexOf("\n");
      chunks.push(newline < 0 ? chunk : chunk.slice(0, newline));
      if (newline < 0) return;
      const line = chunks.join("");
      chunks.length = 0;
      if (parts && line === NEXT_UPLOAD_PART && sent < parts.bytesBase64.length) {
        const part = parts.bytesBase64.slice(sent, sent + UPLOAD_PART_CHARS);
        socket.write(`${sent / UPLOAD_PART_CHARS}:${part}\n`);
        sent += part.length;
        return;
      }
      try {
        const parsed: unknown = JSON.parse(line);
        settled = true;
        signal?.removeEventListener("abort", abort);
        socket.end();
        resolveResponse(parsed);
      } catch {
        rejectOnce(new DohcCliError("desktop app returned an invalid response"));
      }
    });
    socket.once("timeout", () => {
      const next = upload
        ? retry
        : verb === "historyUndo"
          ? "Undo may still be finishing. Run the same command again to get its result."
          : VERSION_CHANGE_VERBS.has(verb)
            ? "The version change may still be finishing. Run dohc version list or dohc version conflicts before you try again."
            : verb === "shareCanvas"
              ? "The share may still be finishing. Check Sharing in dohc before you share it again."
              : "If you asked for a change, check whether it happened before you try again.";
      rejectOnce(
        new DohcCliError(`desktop app did not respond within ${waitWords(timeoutMs!)}. ${next}`),
      );
    });
    socket.once("error", () => {
      rejectOnce(new DohcCliError(upload && connected ? retry : "desktop app not running"));
    });
    socket.once("end", () => {
      if (!settled)
        rejectOnce(new DohcCliError(upload ? retry : "desktop app closed the connection"));
    });
  });
}

type RequestForVerb<Verb extends CliVerb> = Extract<CliRequest, { verb: Verb }>;

export async function sendCliRequest<Verb extends CliVerb>(
  requestWithoutToken: Omit<RequestForVerb<Verb>, "token"> | CliRequestWithoutToken,
  options: CliClientOptions = {},
): Promise<CliResultByVerb[Verb]> {
  const platform = options.platform ?? process.platform;
  const automaticDiscovery = options.stateDir === undefined;
  const endpoints = automaticDiscovery
    ? (
        await Promise.all(
          endpointCandidates(options, platform).map((candidate) =>
            resolveEndpoint(candidate, platform),
          ),
        )
      ).filter((endpoint): endpoint is CliEndpoint => endpoint !== null)
    : [await locateCliEndpoint(options)];
  if (endpoints.length === 0) throw new DohcCliError("desktop app not running");

  for (let index = 0; index < endpoints.length; index += 1) {
    const endpoint = endpoints[index]!;
    try {
      const token = await readToken(endpoint.tokenPath);
      const request: CliRequest = cliRequestSchema.parse({
        ...requestWithoutToken,
        door: requestWithoutToken.door ?? "cli",
        token,
        ...runSecretOf(options),
        ...agentSecretOf(requestWithoutToken, options),
      });
      const timeoutMs = options.timeoutMs ?? responseWaitMs(request.verb);
      const rawResponse = options.transport
        ? await options.transport(endpoint.socketPath, JSON.stringify(request), timeoutMs)
        : await readResponseLine(request, endpoint.socketPath, timeoutMs, options.signal);
      const responseVersion = responseVersionEnvelopeSchema.safeParse(rawResponse);
      if (!responseVersion.success) {
        throw new DohcCliError("desktop app returned an invalid response");
      }
      if (responseVersion.data.protocolVersion !== CLI_PROTOCOL_VERSION) {
        throw new DohcCliError(
          cliVersionMismatch(CLI_PROTOCOL_VERSION, responseVersion.data.protocolVersion),
        );
      }
      const response = cliTransportResponseSchema.safeParse(rawResponse);
      if (!response.success) throw new DohcCliError("desktop app returned an invalid response");
      if (!response.data.ok) throw new DohcCliError(response.data.error);
      try {
        return parseCliResult(request.verb as Verb, response.data.result);
      } catch {
        throw new DohcCliError(UNREADABLE_CLI_RESULT);
      }
    } catch (error) {
      const canTryNext =
        automaticDiscovery &&
        index < endpoints.length - 1 &&
        error instanceof DohcCliError &&
        error.message === "desktop app not running";
      if (!canTryNext) throw error;
    }
  }
  throw new DohcCliError("desktop app not running");
}
