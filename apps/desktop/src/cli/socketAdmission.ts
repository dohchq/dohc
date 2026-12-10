// Whether a socket verb may run. Each verb has one admission record: what it
// does from a received share's folder, and what a read-only shared view or a
// joined workspace answers it. `admitSocketCall` resolves the workspace once,
// applies the record, checks who the caller claims to be, and says where the
// call runs. Path and agent-run rules stay with handlers, after their port checks.
import {
  DECLARED_WRITES,
  isDeclaredVerb,
  type CliRequest,
  type CliVerb,
  type DeclaredVerb,
  type DeclaredWriteOf,
  type DeclaredWriteVerb,
} from "@dohc/cli/protocol";
import { SHARE_OMITTED_CONNECTIONS } from "@dohc/workspace-contracts/links";
import { mapNamed } from "@dohc/workspace-contracts/operation-declaration";
import { isSharedWithMePath } from "@dohc/workspace-core";
import { timingSafeEqual } from "node:crypto";
import { realpath } from "node:fs/promises";
import { relative, resolve, sep } from "node:path";
import { deepestRoot, pathUnderRoot } from "../workspaces/workspaceRootIdentity";
import type {
  CliConnectedAgent,
  CliRegistryWorkspace,
  CliRunCaller,
  CliServerOptions,
  CliWorkspaceContext,
} from "./cliServer";

// A refusal the caller reads as one "dohc: …" line. It counts as refused, not
// as an error.
export class CliCommandError extends Error {
  constructor(message: string) {
    super(namesDohc(message) ? message : `dohc: ${message}`);
    this.name = "CliCommandError";
  }
}

// A line that already starts with dohc, as "dohc: …" or a sentence such as "dohc could not…", names it once.
export function namesDohc(message: string): boolean {
  return /^dohc[: ]/u.test(message);
}

const TOKEN_RE = /^[a-f0-9]{64}$/u;

export function tokenMatches(expected: string, supplied: string): boolean {
  if (!TOKEN_RE.test(supplied)) return false;
  const expectedBytes = Buffer.from(expected, "hex");
  const suppliedBytes = Buffer.from(supplied, "hex");
  return (
    expectedBytes.length === suppliedBytes.length && timingSafeEqual(expectedBytes, suppliedBytes)
  );
}

export async function resolveCliWorkspace(
  cwd: string,
  workspaces: readonly CliRegistryWorkspace[],
): Promise<CliRegistryWorkspace | null> {
  // Needs the native realpath: the folder's real name, as the system reports it.
  const absoluteCwd = await realpath(resolve(cwd)).catch(() => null);
  if (absoluteCwd === null) return null;
  const roots = (
    await Promise.all(
      workspaces.map(async (workspace) => {
        const root = await realpath(resolve(workspace.rootPath)).catch(() => null);
        return root === null ? [] : [{ entry: workspace, path: root }];
      }),
    )
  ).flat();
  // The deepest root among the cwd's folders, matched on disk when Linux
  // keeps another spelling of a folder that ignores capitals.
  return (await deepestRoot(absoluteCwd, roots))?.entry ?? null;
}

// Answers a verb gives both from a received share's folder and when its
// workspace lacks the port.
const unavailable = (reason: string) => () => ({ ok: false as const, reason });
export const keptCopiesUnavailable = unavailable("kept copies are not available in this workspace");
export const liveDocumentsUnavailable = unavailable(
  "Live documents can be listed, stopped, and resumed only in the original workspace. Open it to continue.",
);
export const keptEditsUnavailable = unavailable(
  "Kept edits are kept only in the original workspace. Open it to continue.",
);
export const versionsUnavailable = unavailable(
  "Versions belong to the owning workspace. Open it to continue.",
);
export const heldChangesUnavailable = unavailable(
  "Held changes are kept only in the original workspace. Open it to continue.",
);

// Where a verb runs. Device verbs act on this computer's dohc, not on a
// workspace; declared reads read the registry workspace without opening it;
// every other verb runs in the opened workspace.
const UPDATE_VERBS = ["updateCheck", "updateDownload", "updateRestart"] as const;
export type UpdateRequest = Extract<CliRequest, { verb: (typeof UPDATE_VERBS)[number] }>;
export function isUpdateRequest(request: CliRequest): request is UpdateRequest {
  return (UPDATE_VERBS as readonly string[]).includes(request.verb);
}

const DIRECT_VERBS = [
  "directList",
  "directRead",
  "directSend",
  "directAttachment",
  "directMarkRead",
  "directBlock",
] as const;
export type DirectRequest = Extract<CliRequest, { verb: (typeof DIRECT_VERBS)[number] }>;
export function isDirectRequest(request: CliRequest): request is DirectRequest {
  return (DIRECT_VERBS as readonly string[]).includes(request.verb);
}

type DeclaredRequest = Extract<CliRequest, { verb: DeclaredVerb }>;
function isDeclaredRequest(request: CliRequest): request is DeclaredRequest {
  return isDeclaredVerb(request.verb);
}

type DeviceRequest =
  | DirectRequest
  | UpdateRequest
  | Extract<CliRequest, { verb: "accountDeletePreview" | "accountDelete" | "workspaceStatus" }>;
function isDeviceRequest(request: CliRequest): request is DeviceRequest {
  return (
    isDirectRequest(request) ||
    isUpdateRequest(request) ||
    request.verb === "accountDeletePreview" ||
    request.verb === "accountDelete" ||
    request.verb === "workspaceStatus"
  );
}

// A received share's folder sits under shared-with-me in your own workspace.
// Commands for your workspace as its owner, and chat, run from your own
// folder instead.
const OWNER_COMMAND_IN_RECEIVED_SHARE =
  "This command isn't available in a folder others share with you. Run it from your own workspace's folder.";
const CHAT_IN_RECEIVED_SHARE =
  "Chat isn't available from the command line in a folder others share with you. Run this command from your own workspace's folder.";

// What a verb does from a received share's folder: it runs ("anywhere"), is
// refused with one of the sentences above, or gives its own refusal as its
// answer. Direct messages also count a read-only view, and the caller's own
// folder before it named a workspace, as a received share.
type ReceivedShareRule = "anywhere" | "owner" | "chat" | { readonly answer: unknown };

// The sentence a read-only shared view answers a write of each kind.
const READ_ONLY_REFUSALS = {
  file: "This workspace is read-only. Write in the owning workspace.",
  collection: "collection writes are not available in a read-only shared view",
  document: "document changes are not available in a read-only shared view",
  chat: "chats are not available in a read-only shared view",
} as const;

// What an agent may write in a joined workspace is what the person may: a
// post or reply in a Group, a comment on a file, a reaction, a new page, a
// page edit or a Collection record at Edit, and a Group for an admin. Each
// verb's own path and the relay decide the level and the role. Every other
// write refuses with one of these sentences.
const JOINED_REFUSALS = {
  runs: null,
  pages: "In a joined workspace agents add pages with dohc document create.",
  owner: "Only the owner's computer does this.",
  export: "Export chats from the owner's workspace.",
  watch: "Chat waits need a workspace you own.",
} as const;

// A write a read-only shared view refuses. In a joined workspace it runs or
// is refused as `joined` says: by default a file write points to pages and any
// other write to the owner's computer. A verb without one decides in its
// handler, or is not a write.
interface ReadOnlyRule {
  readonly refuse: keyof typeof READ_ONLY_REFUSALS;
  readonly joined?: keyof typeof JOINED_REFUSALS;
}

type Rule<Request, Value> = Value | ((request: Request) => Value);

interface VerbAdmission<Request extends CliRequest> {
  readonly share: Rule<Request, ReceivedShareRule>;
  readonly readOnly?: Rule<Request, ReadOnlyRule | undefined>;
  // Refused for anyone but an agent, before the workspace is looked up.
  readonly agentsOnly?: string;
}

type AdmissionTable<Verb extends CliVerb> = {
  readonly [V in Verb]: VerbAdmission<Extract<CliRequest, { verb: V }>>;
};

const chatWrite = { refuse: "chat", joined: "runs" } as const;
const keptEditsInOwner = { answer: keptEditsUnavailable() };
const liveDocumentsInOwner = { answer: liveDocumentsUnavailable() };
const versionsInOwner = { share: { answer: versionsUnavailable() } };
const historyInOwner = {
  ok: false as const,
  reason: "History operations require the owning workspace. Open it to continue.",
};
// A Collection request with one of these names the Collection by its path.
const DATASET_PATH_FIELDS = ["datasetPath", "descriptorPath", "definition"] as const;
const DIRECT_SHARE_REFUSED = {
  answer: {
    ok: false,
    reason: "Direct message tools can't run from a shared folder or received share.",
  },
};

// The type refuses a declared write's verb here, so a record left behind
// cannot replace the declared one.
const HAND_WRITTEN_ADMISSION: AdmissionTable<Exclude<CliVerb, DeclaredWriteVerb>> = {
  // Reads. Account deletion is the account's, not a workspace's.
  chatLinks: { share: "anywhere" },
  chatFileMentions: { share: "anywhere" },
  outsideChanges: { share: "owner" },
  drawingRead: { share: "owner" },
  planUndoAgentRun: { share: "owner" },
  inboxList: { share: "owner" },
  workspaceSearch: { share: "owner" },
  memberAppsList: { share: "anywhere" },
  memberAppInspect: { share: "anywhere" },
  linksConnections: { share: { answer: SHARE_OMITTED_CONNECTIONS } },
  memberAppSource: { share: "anywhere" },
  linksEdges: { share: "anywhere" },
  linksIn: { share: "anywhere" },
  linksResolve: { share: "anywhere" },
  accountDeletePreview: { share: "anywhere" },
  accountDelete: { share: "anywhere" },
  directList: { share: DIRECT_SHARE_REFUSED },
  directRead: { share: DIRECT_SHARE_REFUSED },
  directSend: { share: DIRECT_SHARE_REFUSED },
  directAttachment: { share: DIRECT_SHARE_REFUSED },
  directMarkRead: { share: DIRECT_SHARE_REFUSED },
  directBlock: { share: DIRECT_SHARE_REFUSED },
  accessRefresh: { share: "anywhere" },
  accessObject: { share: "anywhere" },
  accessSharing: { share: "anywhere" },
  groups: { share: "anywhere" },
  threads: { share: "anywhere" },
  inbox: { share: "anywhere" },
  notices: { share: "anywhere" },
  grep: { share: "anywhere" },
  moments: { share: "anywhere" },
  moment: { share: "anywhere" },
  fileChats: { share: "anywhere" },
  chat: { share: "anywhere" },
  groupsFull: { share: "anywhere" },
  collectionQuery: { share: "anywhere" },
  collectionRecord: { share: "anywhere" },
  documentRead: { share: "anywhere" },
  workspaceStatus: { share: "anywhere" },
  automationList: { share: "anywhere" },
  // These act on the paths they name, which the path rules check.
  collectionSetFields: { share: "anywhere", readOnly: { refuse: "collection", joined: "runs" } },
  collectionCreateRecord: { share: "anywhere", readOnly: { refuse: "collection", joined: "runs" } },
  fileWrite: { share: "anywhere", readOnly: { refuse: "file" } },
  fileDuplicate: { share: "anywhere", readOnly: { refuse: "file" } },
  fileMove: { share: "anywhere", readOnly: { refuse: "file" } },
  fileDelete: { share: "anywhere", readOnly: { refuse: "file" } },
  documentEdit: { share: "anywhere", readOnly: { refuse: "document", joined: "runs" } },
  documentCreate: { share: "anywhere", readOnly: { refuse: "document", joined: "runs" } },
  heldNoteChange: { share: "anywhere", readOnly: { refuse: "document" } },
  automationSwitch: { share: "anywhere" },
  automationRuns: { share: "anywhere" },
  automationRun: { share: "anywhere" },
  automationRetry: { share: "anywhere" },
  automationPress: { share: "anywhere" },
  automationButtons: { share: "anywhere" },
  dataset: {
    share: (request) =>
      DATASET_PATH_FIELDS.some((field) => field in request.args.request) ? "anywhere" : "owner",
  },
  appPublication: {
    share: (request) =>
      request.args.request.action === "stage" ||
      request.args.request.action === "listStaged" ||
      request.args.request.action === "approveStaged" ||
      request.args.request.action === "discardStaged"
        ? "owner"
        : "appRoot" in request.args.request && typeof request.args.request.appRoot === "string"
          ? "anywhere"
          : "owner",
  },
  stopSync: { share: "owner" },
  shareCopy: { share: "owner" },
  shareAgents: { share: "owner" },
  shareDisconnect: { share: "owner" },
  automationHost: { share: "owner" },
  webhookList: { share: "owner" },
  members: { share: "owner" },
  keptCopies: { share: "owner" },
  saveKeptCopy: { share: "owner" },
  keepOutsideChange: { share: "owner" },
  retainedCopies: { share: "owner" },
  deleteRetainedCopies: { share: "owner" },
  ownerAppResponses: { share: "owner" },
  groupCreate: { share: "chat", readOnly: chatWrite },
  post: { share: "chat", readOnly: chatWrite },
  reply: { share: "chat", readOnly: chatWrite },
  nothingToReport: { share: "chat", readOnly: { refuse: "chat" } },
  react: { share: "chat", readOnly: chatWrite },
  chatDelete: { share: "chat", readOnly: chatWrite },
  fileChatStart: { share: "chat", readOnly: chatWrite },
  export: { share: "chat", readOnly: { refuse: "chat", joined: "export" } },
  watch: {
    share: "chat",
    agentsOnly: "Chat watch is for agents. Use chat inbox for your unread threads.",
    readOnly: { refuse: "chat", joined: "watch" },
  },
  link: { share: "chat" },
  show: {
    share: (request) => (request.args.peek ? "anywhere" : "chat"),
    readOnly: (request) => (request.args.peek ? undefined : chatWrite),
  },
  liveKeptEdits: { share: keptEditsInOwner },
  saveRecoveryCopy: { share: keptEditsInOwner },
  retryKeptEdits: { share: keptEditsInOwner },
  stopAgain: { share: keptEditsInOwner },
  // Protected copies stay on the computer of the workspace that kept them.
  discardProtectedCopy: { share: { answer: keptCopiesUnavailable() } },
  liveDocuments: { share: liveDocumentsInOwner },
  liveStop: { share: liveDocumentsInOwner },
  documentHeld: { share: { answer: heldChangesUnavailable() } },
  historyOperation: { share: { answer: historyInOwner } },
  // Every refused Undo carries a refusal.
  historyUndo: { share: { answer: { ...historyInOwner, refusal: { code: "unexplained" } } } },
  versionList: versionsInOwner,
  versionCompare: versionsInOwner,
  versionConflicts: versionsInOwner,
  versionCreate: versionsInOwner,
  versionSwitch: versionsInOwner,
  versionMerge: versionsInOwner,
  versionUpdate: versionsInOwner,
  versionArchive: versionsInOwner,
  versionResolve: versionsInOwner,
};

// A declared write names its rules on its declaration. One that gives its own
// answer from a received share keeps it here, and the type requires each.
type OwnAnswerVerb = {
  [
    Verb in DeclaredWriteVerb
  ]: DeclaredWriteOf<Verb>["socket"]["admission"]["receivedShare"] extends "own-answer"
    ? Verb
    : never;
}[DeclaredWriteVerb];
const DECLARED_OWN_ANSWERS: { readonly [Verb in OwnAnswerVerb]: { answer: unknown } } = {
  // Protected copies stay on the computer of the workspace that kept them.
  restoreProtectedCopy: { answer: keptCopiesUnavailable() },
  liveResume: liveDocumentsInOwner,
};
const READ_ONLY_KIND = {
  "refuse-chat": "chat",
  "refuse-document": "document",
  "refuse-collection": "collection",
  "refuse-file": "file",
} as const;
const DECLARED_WRITE_ADMISSION = mapNamed(
  DECLARED_WRITES,
  ({ socket: { verb, admission } }): VerbAdmission<CliRequest> => ({
    share:
      admission.receivedShare === "own-answer"
        ? DECLARED_OWN_ANSWERS[verb as OwnAnswerVerb]
        : admission.receivedShare,
    readOnly:
      admission.readOnlyWorkspace === "handler-decides"
        ? undefined
        : { refuse: READ_ONLY_KIND[admission.readOnlyWorkspace] },
  }),
);

export const SOCKET_ADMISSION: AdmissionTable<CliVerb> = {
  ...HAND_WRITTEN_ADMISSION,
  ...DECLARED_WRITE_ADMISSION,
};

function admissionOf(request: CliRequest) {
  const record = SOCKET_ADMISSION[request.verb] as VerbAdmission<CliRequest>;
  return {
    share: typeof record.share === "function" ? record.share(request) : record.share,
    readOnly: typeof record.readOnly === "function" ? record.readOnly(request) : record.readOnly,
    agentsOnly: record.agentsOnly,
  };
}

export type AdmittedCall =
  // The verb's own answer from a received share, given instead of running it.
  | { at: "refused"; answer: unknown }
  // `workspace` is the caller's registry entry when the received-share rule
  // looked it up (update and direct-message verbs), else null.
  | { at: "device"; request: DeviceRequest; workspace: CliRegistryWorkspace | null }
  // `open` checks the caller and opens the workspace, for a read that needs it.
  | {
      at: "registry";
      request: DeclaredRequest;
      workspace: CliRegistryWorkspace;
      open(): Promise<CliWorkspaceContext>;
    }
  | {
      at: "workspace";
      request: Exclude<CliRequest, DeviceRequest | DeclaredRequest>;
      context: CliWorkspaceContext;
    };

// Admits one request, or throws a CliCommandError with its refusal. It names
// the workspace the request runs in: a request that names its workspace runs
// from that workspace's folder, and a run id stays only when the caller
// proves it is that run. Both change `request` in place.
export async function admitSocketCall(
  request: CliRequest,
  caller: { runSecret?: string; workspaceId?: string; signal?: AbortSignal },
  options: CliServerOptions,
): Promise<AdmittedCall> {
  const callerCwd = request.args.cwd;
  // Undefined until looked up; null outside every workspace.
  let workspace: CliRegistryWorkspace | null | undefined;
  if (caller.workspaceId !== undefined) {
    workspace = await namedWorkspace(caller.workspaceId, options);
    request.args.cwd = workspace.rootPath;
  }
  const admission = admissionOf(request);
  if (admission.share !== "anywhere") {
    workspace ??= await resolveCliWorkspace(request.args.cwd, options.listWorkspaces());
    const direct = isDirectRequest(request);
    const inShare =
      (await isInReceivedShare(request.args.cwd, workspace, direct)) ||
      (direct &&
        callerCwd !== request.args.cwd &&
        (await isInReceivedShare(
          callerCwd,
          await resolveCliWorkspace(callerCwd, options.listWorkspaces()),
          true,
        )));
    if (inShare) {
      if (admission.share === "owner") throw new CliCommandError(OWNER_COMMAND_IN_RECEIVED_SHARE);
      if (admission.share === "chat") throw new CliCommandError(CHAT_IN_RECEIVED_SHARE);
      return { at: "refused", answer: admission.share.answer };
    }
  }
  if (admission.agentsOnly !== undefined) {
    if (request.args.actor !== "agent") throw new CliCommandError(admission.agentsOnly);
    // A wait stops here when its caller has already gone.
    caller.signal?.throwIfAborted();
  }
  if (isDeviceRequest(request)) return { at: "device", request, workspace: workspace ?? null };
  if (workspace === undefined)
    workspace = await resolveCliWorkspace(request.args.cwd, options.listWorkspaces());
  if (!workspace) throw new CliCommandError("not inside a dohc workspace");
  const found = workspace;
  if (isDeclaredRequest(request)) {
    if (found.readOnly && admission.share === "owner")
      throw new CliCommandError(OWNER_COMMAND_IN_RECEIVED_SHARE);
    return {
      at: "registry",
      request,
      workspace: found,
      open: () => openForCaller(request, found, admission.readOnly, caller.runSecret, options),
    };
  }
  return {
    at: "workspace",
    request,
    context: await openForCaller(request, found, admission.readOnly, caller.runSecret, options),
  };
}

// Only an id this computer's registry lists selects a workspace; a
// workspace's name never does, because other people can change it.
async function namedWorkspace(
  workspaceId: string,
  options: CliServerOptions,
): Promise<CliRegistryWorkspace> {
  const named = options.listWorkspaces().find((workspace) => workspace.workspaceId === workspaceId);
  if (!named) throw new CliCommandError("No workspace on this computer has this id.");
  // Two registry entries can share a folder. The request must run in the
  // one it named, never in the other.
  const resolved = await resolveCliWorkspace(named.rootPath, options.listWorkspaces());
  if (!resolved) throw new CliCommandError("This workspace's folder is missing on this computer.");
  if (resolved.workspaceId !== workspaceId)
    throw new CliCommandError(
      "This workspace's folder belongs to another workspace on this computer.",
    );
  return named;
}

async function isInReceivedShare(
  cwd: string,
  workspace: CliRegistryWorkspace | null,
  includeReadOnly: boolean,
): Promise<boolean> {
  if (!workspace) return false;
  if (includeReadOnly && workspace.readOnly) return true;
  // Needs the native realpath: the folder's real name, as the system reports it.
  const root = await realpath(workspace.rootPath);
  const folder = await pathUnderRoot(root, await realpath(cwd));
  return folder !== null && isSharedWithMePath(relative(root, folder).split(sep).join("/"));
}

async function openForCaller(
  request: CliRequest,
  workspace: CliRegistryWorkspace,
  readOnly: ReadOnlyRule | undefined,
  runSecret: string | undefined,
  options: CliServerOptions,
): Promise<CliWorkspaceContext> {
  // An agent you run is named once, here. A person is never one, and a run
  // never names one.
  const { agentId } = request.args;
  let connected: CliConnectedAgent | null = null;
  if (agentId !== undefined) {
    if (request.args.actor !== "agent")
      throw new CliCommandError(
        'Only an agent works as an agent you run. Send actor "agent" with its id.',
      );
    if ("runId" in request.args && request.args.runId)
      throw new CliCommandError("An agent you run is not a run. Send its id without a run id.");
    connected = await options.connectedAgent(workspace.workspaceId, agentId);
    if (!connected) throw new CliCommandError("No agent you run has this id in Settings › Agents.");
    if (!connected.handle)
      throw new CliCommandError(
        "Give this agent a name with a letter or digit in Settings › Agents, so @ can reach it.",
      );
  }
  // An agent you run is never part of a run, even one whose secret it holds.
  const run = connected ? undefined : provenRun(workspace.workspaceId, runSecret, options);
  if ("runId" in request.args && request.args.runId) {
    const runWorkspaceId = options.agentRunWorkspace(request.args.runId);
    // A run id is only a claim unless the request proves it is that run.
    if (runWorkspaceId === undefined || !provenRun(runWorkspaceId, runSecret, options))
      delete request.args.runId;
    else if (runWorkspaceId !== workspace.workspaceId)
      throw new CliCommandError("Agent runs cannot write in another workspace.");
    else request.args.actor = "agent";
  }
  if (workspace.readOnly && readOnly) {
    const refusal = workspace.joined
      ? JOINED_REFUSALS[readOnly.joined ?? (readOnly.refuse === "file" ? "pages" : "owner")]
      : READ_ONLY_REFUSALS[readOnly.refuse];
    if (refusal) throw new CliCommandError(refusal);
  }
  const opened = await options.openWorkspace(workspace);
  const context = connected ? { ...opened, connected } : opened;
  return run === undefined ? context : { ...context, run };
}

// The run dohc dispatched in the workspace, when the request carries that
// run's secret.
function provenRun(
  workspaceId: string,
  runSecret: string | undefined,
  options: CliServerOptions,
): CliRunCaller | undefined {
  const secret = options.dispatchedRunSecret(workspaceId);
  const agentId = options.dispatchedAgent(workspaceId);
  if (
    runSecret === undefined ||
    secret === null ||
    agentId === null ||
    !tokenMatches(secret, runSecret)
  )
    return undefined;
  return { agentId, runId: options.dispatchedRunId(workspaceId) };
}
