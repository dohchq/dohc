// Every socket verb's admission, as a caller sees it. One minimal request per
// verb goes through the socket's request line in each situation below: a
// received share, a read-only view, a canvas someone shared, a joined
// workspace, an agent run, a private question, a path that escapes the
// workspace, and more. Every port answers by throwing `reached:<port>`, so a
// request admission lets through names the first port its handler reached.
// socketAdmission.audit.expected.txt records each answer, how the request
// counts as a tool outcome, and what the handler reached, so a change to
// admission cannot hide a changed refusal.
import { CLI_PROTOCOL_VERSION, type CliVerb } from "@dohc/cli/protocol";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createTestScratch, removeTestScratch } from "../workspaces/testTemp";
import type { AgentRunSlot } from "../agents/activeAgentRun";
import {
  disposeCliServerRuntime,
  handleCliRequestLine,
  type CliRegistryWorkspace,
  type CliServerOptions,
  type CliToolInvocationEvent,
} from "./cliServer";
import { secretHash } from "./socketAdmission";
import { SOCKET_SAMPLES } from "./socketAdmission.samples.testSupport";

const TOKEN = "a".repeat(64);
const RUN_SECRET = "b".repeat(64);
const ASK_SECRET = `ask-${"d".repeat(64)}`;
const AGENT_SECRET = "c".repeat(64);
const WORKSPACE_ID = "ws-1";
const RUN_ID = "run-1";

type Args = Record<string, unknown>;
interface Situation {
  cwd: "subfolder" | "root" | "received share" | "outside";
  // "canvas" is one canvas shared with you by name, so it builds Personal apps.
  // One opened from a link does not. "read-only" is any other received share.
  view?: "read-only" | "canvas" | "joined";
  // "none": every optional port is absent, on the options and the workspace.
  ports?: "none";
  // An agent run in another workspace, one in this workspace that the caller
  // does not prove it is, the caller's own run, proven by its secret, or a run
  // that ended, whose secret the caller still sends.
  run?: "elsewhere" | "here" | "proven" | "ended";
  // The run is a Room's. Elsewhere, the caller holds that Room run's secret
  // unless the situation is unproven. Any other run is an automation's.
  room?: true;
  unproven?: true;
  // Your agent is answering a private question about this workspace, and is
  // the caller or not.
  privateQuestion?: "caller" | "not the caller";
  // The request names its workspace by id, so it runs from the workspace's folder.
  namesWorkspace?: true;
  // A request naming an agent carries that agent's secret unless it sends
  // none or another.
  agentSecret?: "none" | "wrong";
  args?: (args: Args) => Args;
}

// Keys whose string values name a path the caller spelled relative to its
// folder. Absolute paths ("<abs>") stay as they are.
const PATH_KEYS = new Set([
  "path",
  "fromPath",
  "toPath",
  "recordPath",
  "collectionPath",
  "datasetPath",
  "descriptorPath",
  "migrationPath",
  "sourcePath",
  "savePath",
  "appRoot",
  "schemaPath",
  "operationsPath",
  "paths",
  "attachments",
]);
function withPaths(value: unknown, replace: (path: string) => string, key = ""): unknown {
  if (typeof value === "string")
    return PATH_KEYS.has(key) && value !== "<abs>" ? replace(value) : value;
  if (Array.isArray(value)) return value.map((item) => withPaths(item, replace, key));
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([name, item]) => [name, withPaths(item, replace, name)]),
    );
  return value;
}
const escaping = (args: Args) => withPaths(args, () => "../escape.md") as Args;
// Traversal wins over a colon on every system, so the answer shows whether the
// colon spelling check ran first.
const colon = (args: Args) => withPaths(args, () => "../a:b.md") as Args;
const AGENT_YOU_RUN = "agent-you-run";
const asPerson = (args: Args) => ({ ...args, actor: "human" });
const asAgentYouRun = (args: Args) => ({ ...args, agentId: AGENT_YOU_RUN });

const SITUATIONS: Readonly<Record<string, Situation>> = {
  "owner, from a subfolder": { cwd: "subfolder" },
  "received share": { cwd: "received share" },
  "received share, workspace named by id": { cwd: "received share", namesWorkspace: true },
  "outside any workspace": { cwd: "outside" },
  "read-only view": { cwd: "root", view: "read-only" },
  "received canvas": { cwd: "root", view: "canvas" },
  "received canvas, no optional ports": { cwd: "root", view: "canvas", ports: "none" },
  "received canvas, agent you run": { cwd: "root", view: "canvas", args: asAgentYouRun },
  "received canvas, proven agent run": { cwd: "root", view: "canvas", run: "proven" },
  "received canvas, agent run elsewhere": { cwd: "root", view: "canvas", run: "elsewhere" },
  "received canvas, Room agent run elsewhere, caller proven": {
    cwd: "root",
    view: "canvas",
    run: "elsewhere",
    room: true,
  },
  "received canvas, private question past its own check": {
    cwd: "root",
    view: "canvas",
    privateQuestion: "caller",
  },
  "received canvas, during a private question": {
    cwd: "root",
    view: "canvas",
    privateQuestion: "not the caller",
  },
  "own home, private question past its own check": { cwd: "root", privateQuestion: "caller" },
  "own home, during a private question": { cwd: "root", privateQuestion: "not the caller" },
  "joined workspace": { cwd: "root", view: "joined" },
  "read-only view, no optional ports": { cwd: "root", view: "read-only", ports: "none" },
  "read-only view, proven agent run": { cwd: "root", view: "read-only", run: "proven" },
  "read-only view, agent run elsewhere": { cwd: "root", view: "read-only", run: "elsewhere" },
  "no optional ports": { cwd: "subfolder", ports: "none" },
  "unknown agent you run": { cwd: "subfolder", args: (args) => ({ ...args, agentId: "nobody" }) },
  "path outside the workspace": { cwd: "subfolder", args: escaping },
  "path with a colon": { cwd: "subfolder", args: colon },
  "agent run in another workspace": { cwd: "subfolder", run: "elsewhere" },
  "agent run here, caller not proven": { cwd: "subfolder", run: "here" },
  "proven agent run": { cwd: "subfolder", run: "proven" },
  "proven agent run, path outside the workspace": {
    cwd: "subfolder",
    run: "proven",
    args: escaping,
  },
  // Who each write is: the person, and an agent you run, with and without a
  // run holding the workspace. A person's claim during a run is the agent's.
  "a person": { cwd: "subfolder", args: asPerson },
  "a person, agent run here": { cwd: "subfolder", run: "here", args: asPerson },
  "agent you run": { cwd: "subfolder", args: asAgentYouRun },
  "agent you run, agent run here": { cwd: "subfolder", run: "here", args: asAgentYouRun },
  "proven Room agent run": { cwd: "subfolder", run: "proven", room: true },
  "Room agent run here, caller not proven": { cwd: "subfolder", run: "here", room: true },
  "Room agent run elsewhere, caller proven": { cwd: "subfolder", run: "elsewhere", room: true },
  "a person, Room agent run here": { cwd: "subfolder", run: "here", room: true, args: asPerson },
  "agent you run, Room agent run here": {
    cwd: "subfolder",
    run: "here",
    room: true,
    args: asAgentYouRun,
  },
  "agent run ended, caller sends its secret": { cwd: "subfolder", run: "ended" },
  "a person, automation run elsewhere": { cwd: "subfolder", run: "elsewhere", args: asPerson },
  "a person, Room agent run elsewhere": {
    cwd: "subfolder",
    run: "elsewhere",
    room: true,
    unproven: true,
    args: asPerson,
  },
  "agent you run, Room agent run elsewhere": {
    cwd: "subfolder",
    run: "elsewhere",
    room: true,
    unproven: true,
    args: asAgentYouRun,
  },
  "Room agent run elsewhere, caller sends no run secret": {
    cwd: "subfolder",
    run: "elsewhere",
    room: true,
    unproven: true,
  },
  // An agent id alone proves nothing: only its secret does.
  "agent you run, no secret": { cwd: "subfolder", args: asAgentYouRun, agentSecret: "none" },
  "agent you run, wrong secret": { cwd: "subfolder", args: asAgentYouRun, agentSecret: "wrong" },
  "agent you run, wrong secret, Room agent run here": {
    cwd: "subfolder",
    run: "here",
    room: true,
    args: asAgentYouRun,
    agentSecret: "wrong",
  },
  "agent you run, no secret, proven Room agent run": {
    cwd: "subfolder",
    run: "proven",
    room: true,
    args: asAgentYouRun,
    agentSecret: "none",
  },
  "agent you run, also sends a Room agent run's secret": {
    cwd: "subfolder",
    run: "proven",
    room: true,
    args: asAgentYouRun,
  },
};

// Optional members of CliWorkspaceContext and CliServerOptions. A situation
// without optional ports leaves these out; otherwise each one is a port.
const OPTIONAL_CONTEXT = new Set([
  "stopSync",
  "shareCopy",
  "shareLinkAgents",
  "canvasShares",
  "deleteMessage",
  "access",
  "dataset",
  "ownerAppResponses",
  "appPublication",
  "accountReadOwner",
  "admin",
  "makeWorkReference",
  "canvasLink",
  "receivedFiles",
  "saveReceivedFile",
  "receivedCanvas",
  "heldChange",
  "createGroup",
  "collections",
  "documents",
  "drawings",
  "writeFiles",
  "historyOperation",
  "historyUndo",
  "duplicateFile",
  "movePath",
  "deletePath",
  "versions",
  "keptCopies",
  "agentRunUndo",
  "heldNoteChange",
  "retainedCopies",
  "keptEdits",
  "liveDocuments",
  "automations",
  "buttons",
  "inbox",
]);
const OPTIONAL_PORTS = [
  "serverAccount",
  "readWorkspaceStatus",
  "notices",
  "agentSetup",
  "updates",
  "reads",
  "chatRuns",
  "agentWaiting",
];
// Optional CliServerOptions settings that are not ports: absent, so the
// server uses its defaults.
const OPTION_SETTINGS = [
  "onError",
  "onDebug",
  "platform",
  "regexScanTimeoutMs",
  "chatReadSyncBudgetMs",
  "runMessageLinkRetryMs",
  "runMessageLinkDeadlineMs",
  "requestIdLimits",
  "runMessageLinkForegroundBudgetMs",
  "runMessageLinkRecoveryRetryMs",
  "runMessageLinkRecoveryMaxPending",
  "runMessageLinkRecoveryMaxAttempts",
  "runMessageLinkRecoveryMaxAgeMs",
  "onRunMessageLinkPending",
  "onRunMessageLinkSettled",
  "onRunMessageLinkAbandoned",
];

// JSON with the scratch folder as <scratch> and forward slashes in it, and
// generated ids as <uuid>, so the expected file is the same on every run.
function shown(value: unknown, limit = Infinity): string {
  try {
    const text = JSON.stringify(value, (_key, item: unknown) => {
      if (typeof item === "function") return "[port]";
      if (item instanceof AbortSignal) return "[signal]";
      if (item instanceof Uint8Array) return `[${item.byteLength} bytes]`;
      if (typeof item !== "string" || scratch === "") return item;
      const forward = scratch.split("\\").join("/");
      return item
        .split("\\")
        .join("/")
        .split(forward)
        .join("<scratch>")
        .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<uuid>");
    });
    if (text === undefined) return "undefined";
    return text.length > limit ? `${text.slice(0, limit)}…` : text;
  } catch {
    return "[unprintable]";
  }
}

// A port: any member is another port, and a call records itself and throws.
function port(path: string, reached: string[]): unknown {
  return new Proxy(function () {}, {
    get(_target, key) {
      if (typeof key === "symbol" || key === "then") return undefined;
      return port(`${path}.${key}`, reached);
    },
    apply(_target, _this, args: unknown[]) {
      reached.push(`${path}(${args.map((arg) => shown(arg, 160)).join(", ")})`);
      throw new Error(`reached:${path}`);
    },
  });
}

// The given members, and a port for any other member unless it is optional
// and the situation has none. `members` lists the ports a real object has as
// its own properties, so a spread copy keeps them.
function ported<T extends object>(
  given: T,
  path: string,
  reached: string[],
  absent: ReadonlySet<string>,
  members: readonly string[] = [],
): T {
  const listed = members.filter((key) => !absent.has(key) && !Object.hasOwn(given, key));
  return new Proxy(given, {
    get(target, key) {
      if (typeof key === "symbol" || key === "then") return undefined;
      if (Object.hasOwn(target, key)) return (target as Record<string, unknown>)[key];
      if (absent.has(key)) return undefined;
      return port(`${path}.${key}`, reached);
    },
    has(target, key) {
      return typeof key === "string" && (Object.hasOwn(target, key) || !absent.has(key));
    },
    ownKeys(target) {
      return [...Reflect.ownKeys(target), ...listed];
    },
    getOwnPropertyDescriptor(target, key) {
      if (typeof key === "string" && listed.includes(key))
        return {
          value: port(`${path}.${key}`, reached),
          enumerable: true,
          configurable: true,
          writable: true,
        };
      return Reflect.getOwnPropertyDescriptor(target, key);
    },
  });
}

// CliWorkspaceContext's required ports.
const REQUIRED_CONTEXT = [
  "store",
  "dispatchStore",
  "fileObjectIdForPath",
  "filePathForObjectId",
  "listMoments",
  "readMoment",
  "daemonReads",
];

let scratch = "";
let root: string;
let folders: Record<Situation["cwd"], string>;

beforeAll(async () => {
  scratch = await realpath(await createTestScratch("dohc-socket-admission-"));
  root = join(scratch, "workspace");
  folders = {
    root,
    subfolder: join(root, "notes"),
    "received share": join(root, "shared-with-me", "from-sam", "notes"),
    outside: join(scratch, "outside"),
  };
  for (const folder of Object.values(folders)) await mkdir(folder, { recursive: true });
  // The canvas the share samples name, so an allowed caller reaches the share.
  const canvas = join(root, "canvas-8f14e45f-ceea-467a-9a36-dedd4bea2543");
  await mkdir(canvas);
  await writeFile(
    join(canvas, "canvas.dohc.json"),
    JSON.stringify({
      version: 1,
      id: "8f14e45f-ceea-467a-9a36-dedd4bea2543",
      title: "Shop",
      channelName: "shop",
      roomId: "room-1",
      cards: [],
    }),
  );
});

afterAll(async () => {
  await removeTestScratch(scratch);
});

async function send(verb: CliVerb, sample: Args, situation: Situation) {
  const reached: string[] = [];
  const outcomes: CliToolInvocationEvent["outcome"][] = [];
  let recorded = 0;
  const absent = situation.ports === "none";
  const workspace: CliRegistryWorkspace = {
    workspaceId: WORKSPACE_ID,
    rootPath: root,
    readOnly: situation.view !== undefined,
    joined: situation.view === "joined",
    canvasShareId: situation.view === "canvas" ? "share-1" : undefined,
  };
  const runHere = situation.run === "here" || situation.run === "proven";
  const roomElsewhere =
    situation.run === "elsewhere" && situation.room === true && !situation.unproven;
  const runSlot: AgentRunSlot = {
    run: {
      agentId: "agent-1",
      onBehalfOf: "person-1",
      agentRunId: RUN_ID,
      ...(situation.room
        ? { depth: 0, room: { folder: "canvas-home", wireId: "room-1" } }
        : { depth: 1 }),
      dispatch: "run",
    },
    secret: RUN_SECRET,
  };
  const context = ported(
    {
      ...workspace,
      readOnly: workspace.readOnly === true,
      personalApps: workspace.joined === true || situation.view === "canvas",
      signal: undefined,
      connected: undefined,
      run: undefined,
      keptPages: undefined,
    },
    "context",
    reached,
    absent ? OPTIONAL_CONTEXT : new Set(),
    [...REQUIRED_CONTEXT, ...OPTIONAL_CONTEXT],
  );
  const given = {
    stateDir: join(scratch, "state"),
    nowMs: () => 1_700_000_000_000,
    listWorkspaces: () => [workspace],
    async openWorkspace() {
      reached.push("openWorkspace");
      return context;
    },
    async connectedAgent(_workspaceId: string, agentId: string) {
      reached.push(`connectedAgent(${agentId})`);
      return agentId === AGENT_YOU_RUN
        ? { agentId, name: "Rover", handle: "rover", requesters: [], unattributedCounts: false }
        : null;
    },
    agentRunSlot: (): AgentRunSlot => (runHere ? runSlot : null),
    anyAgentRun: () =>
      situation.privateQuestion !== undefined ||
      (situation.run !== undefined && situation.run !== "ended"),
    // Every run here is a Room's or an automation's.
    anyRoomOrAutomationRun: () => situation.run !== undefined && situation.run !== "ended",
    anyPrivateQuestion: () => situation.privateQuestion !== undefined,
    anyRoomRun: () => !!situation.room && situation.run !== undefined && situation.run !== "ended",
    agentRunWorkspace: (runId: string) => (runHere && runId === RUN_ID ? WORKSPACE_ID : undefined),
    agentRunBySecret: (secret: string): AgentRunSlot =>
      (runHere || roomElsewhere) && secret === RUN_SECRET ? runSlot : null,
    // Its own check, which keeps a question to the page or list it is about,
    // passes everything here, so each answer is what admission does without it.
    privateAsk: (secret: string) =>
      situation.privateQuestion !== undefined && secret === ASK_SECRET
        ? {
            workspaceId: WORKSPACE_ID,
            agentId: "agent-1",
            signal: new AbortController().signal,
            check: async () => void reached.push("privateAsk.check"),
            project: (list: unknown) => list,
            assertCurrent: () => void reached.push("privateAsk.assertCurrent"),
          }
        : undefined,
    agentSecretHashes: async (agentId: string) => ({
      hashes: agentId === AGENT_YOU_RUN ? [secretHash(AGENT_SECRET)] : [],
    }),
    localUserDisplayName: () => "Sam",
    localPersonId: () => "person-1",
    onRead(_context: unknown, target?: unknown) {
      reached.push(`onRead(${shown(target ?? null)})`);
    },
    onWrite(_context: unknown, change: string) {
      reached.push(`onWrite(${change})`);
    },
    onToolInvoked(event: CliToolInvocationEvent) {
      outcomes.push(event.outcome);
    },
    recordSuccess() {
      recorded += 1;
    },
    ...(absent
      ? {}
      : {
          agentSetup: ported({}, "options.agentSetup", reached, new Set()),
          updates: ported({}, "options.updates", reached, new Set()),
        }),
  };
  const options = ported(
    given,
    "options",
    reached,
    new Set(absent ? [...OPTION_SETTINGS, ...OPTIONAL_PORTS] : OPTION_SETTINGS),
  ) as unknown as CliServerOptions;
  const args = situation.args ? situation.args(sample) : sample;
  const agentSecret =
    typeof args.agentId !== "string" || situation.agentSecret === "none"
      ? {}
      : { agentSecret: situation.agentSecret === "wrong" ? "e".repeat(64) : AGENT_SECRET };
  const line = await handleCliRequestLine(
    JSON.stringify({
      token: TOKEN,
      protocolVersion: CLI_PROTOCOL_VERSION,
      ...(situation.run === "proven" || situation.run === "ended" || roomElsewhere
        ? { runSecret: RUN_SECRET }
        : situation.privateQuestion === "caller"
          ? { runSecret: ASK_SECRET }
          : {}),
      ...(situation.namesWorkspace ? { workspaceId: WORKSPACE_ID } : {}),
      ...agentSecret,
      verb,
      args: { cwd: folders[situation.cwd], actor: "agent", ...args },
    }),
    TOKEN,
    options,
  );
  disposeCliServerRuntime(options);
  const { protocolVersion: _version, ...answer } = JSON.parse(line) as Record<string, unknown>;
  return [
    shown(answer, 600),
    `counted ${outcomes.join(",") || "-"}${recorded > 0 ? `, success recorded ${recorded}` : ""}`,
    `reached ${reached.slice(0, 3).join(" → ") || "nothing"}`,
  ].join(" | ");
}

it("records how the socket admits every verb in every situation", async () => {
  const lines: string[] = [];
  for (const verb of Object.keys(SOCKET_SAMPLES).sort() as CliVerb[]) {
    for (const [index, sample] of (SOCKET_SAMPLES[verb] as readonly Args[]).entries()) {
      const outside = join(scratch, "outside", "out").split("\\").join("/");
      const prepared = JSON.parse(JSON.stringify(sample).split("<abs>").join(outside)) as Args;
      lines.push(`## ${verb} #${index + 1} ${shown(sample)}`);
      for (const [name, situation] of Object.entries(SITUATIONS)) {
        const answer = await send(verb, prepared, situation);
        lines.push(`${name}: ${answer}`);
      }
    }
  }
  await expect(lines.join("\n") + "\n").toMatchFileSnapshot("./socketAdmission.audit.expected.txt");
}, 600_000);
