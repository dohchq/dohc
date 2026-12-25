// Whether a socket verb may run. Each verb has one admission record: what it
// does from a received share's folder, and what a read-only shared view or a
// joined workspace answers it. `admitSocketCall` resolves the workspace once,
// applies the record, checks who the caller claims to be, and says where the
// call runs. Each verb's path rule and the agent-run rules live here too;
// handlers apply the run rules after their own port checks.
import {
  DECLARED_VERBS,
  DECLARED_WRITES,
  isDeclaredVerb,
  isDeclaredWriteVerb,
  isWindowReadVerb,
  parseCliResult,
  type CliRequest,
  type CliVerb,
  type DeclaredVerb,
  type DeclaredWrite,
  type DeclaredWriteOf,
  type DeclaredWriteVerb,
} from "@dohc/cli/protocol";
import { SHARE_OMITTED_CONNECTIONS } from "@dohc/workspace-contracts/links";
import { mapNamed, type ReadAdmission } from "@dohc/workspace-contracts/operation-declaration";
import {
  SECRET_READ_DENIED_REASON,
  classifyEngineFilePathForRead,
} from "@dohc/security-contract/engine-path-floor";
import {
  isSharedWithMePath,
  validateUserMaterializePath,
  validateUserReadPath,
  validateUserWritePath,
} from "@dohc/workspace-core";
import { createHash, timingSafeEqual } from "node:crypto";
import { realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { isInside } from "../security/pathContainment";
import { isReceivedListRequest } from "@dohc/cli/dataset";
import { isPersonalAppRequest } from "@dohc/cli/app-publication";
import { DatasetSchemaChangeError } from "../workspaces/datasetSchemaChanges";
import { folderAround, pathUnderRoot } from "../workspaces/workspaceRootIdentity";
import type { AgentRunSlot } from "../agents/activeAgentRun";
import { admitWriter } from "./socketWriter";
import { roomRunReads } from "../workspaces/roomReads";
import { agentRooms, withoutSharedRoomRequests } from "../workspaces/sharedRoomRequests";
import type {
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

// What dohc keeps of a secret it gives out: its SHA-256, in hex.
export function secretHash(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
}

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
  return folderAround(cwd, workspaces);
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
// workspace; declared reads start from the registry workspace and open it
// only when their reader or rules need it; every other verb runs in the
// opened workspace.
const UPDATE_VERBS = ["updateCheck", "updateDownload", "updateRestart"] as const;
export type UpdateRequest = Extract<CliRequest, { verb: (typeof UPDATE_VERBS)[number] }>;
export function isUpdateRequest(request: CliRequest): request is UpdateRequest {
  return (UPDATE_VERBS as readonly string[]).includes(request.verb);
}

const ENDED_RUN = "This agent run ended. Start a new run to try again.";
const ENDED_COPY_VERBS = ["endedCopyPreview", "endedCopyTrash", "endedCopyKeep"] as const;
export type EndedCopyRequest = Extract<CliRequest, { verb: (typeof ENDED_COPY_VERBS)[number] }>;
export function isEndedCopyRequest(request: CliRequest): request is EndedCopyRequest {
  return (ENDED_COPY_VERBS as readonly string[]).includes(request.verb);
}

const PRIVATE_COPY_VERBS = [
  "privateCopyCreate",
  "privateCopyList",
  "privateCopyUpdate",
  "privateCopyReview",
  "privateCopyResolve",
  "privateCopyMerge",
  "privateCopyFinish",
] as const;
export type PrivateCopyRequest = Extract<CliRequest, { verb: (typeof PRIVATE_COPY_VERBS)[number] }>;
export function isPrivateCopyRequest(request: CliRequest): request is PrivateCopyRequest {
  return (PRIVATE_COPY_VERBS as readonly string[]).includes(request.verb);
}

type DeclaredRequest = Extract<CliRequest, { verb: DeclaredVerb }>;
function isDeclaredRequest(request: CliRequest): request is DeclaredRequest {
  return isDeclaredVerb(request.verb);
}

type DeviceRequest =
  | UpdateRequest
  | EndedCopyRequest
  | PrivateCopyRequest
  | Extract<CliRequest, { verb: "accountDeletePreview" | "accountDelete" | "workspaceStatus" }>;
function isDeviceRequest(request: CliRequest): request is DeviceRequest {
  return (
    isUpdateRequest(request) ||
    isEndedCopyRequest(request) ||
    isPrivateCopyRequest(request) ||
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
// answer.
type ReceivedShareRule =
  | "standalone"
  | "anywhere"
  | "owner"
  | "chat"
  | { readonly answer: unknown };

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
  // In a canvas someone shared, you, an agent you run or a private question may
  // use it, and `readOnly` does not apply. The handler must check the path and
  // your access. Under shared-with-me in your own home, `share` still decides.
  readonly receivedCanvas?: true;
  // Refused for anyone but an agent, before the workspace is looked up.
  readonly agentsOnly?: string;
  // For you and agents you run only (refuseRoomAndAutomation): the command
  // changes who has access, shows an invite link or a secret, stops sync, or
  // deletes kept data.
  readonly ownerOnly?: Rule<Request, boolean>;
  // An owner-only command a Room's own run may still use in its home, to build
  // the app it places on the canvas for your review.
  readonly roomBuild?: Rule<Request, boolean>;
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
const ownerOnly = { share: "owner", ownerOnly: true } as const;
// Collection grants say what each app and agent may do; delete and a claimed
// recovery replace the data.
const OWNER_ONLY_DATASET = new Set([
  "setGrant",
  "removeGrant",
  "delete",
  "claimRecovery",
  "confirmApproval",
  // It writes records out of the workspace, to any path.
  "export",
]);
// What publishes an app or changes who can open it.
const OWNER_ONLY_APP = new Set([
  "createLink",
  "withdraw",
  "revokeCollection",
  "removeUser",
  "deploy",
  "rollback",
  "prepare",
  "approve",
  "approveStaged",
  "discardStaged",
  "reviewReactivation",
  "updateIsland",
]);
const CHAINED_CHAT_WRITES = new Set([
  "post",
  "groupCreate",
  "fileChatStart",
  "react",
  "chatDelete",
]);
// A Room's own run builds its app with these, and places it for your review.
export const ROOM_BUILD_ACTIONS = new Set(["prepareLocal", "approve", "cancel"]);
// Declare a new read or write in packages/workspace-contracts/src/*Declarations.ts
// and run `pnpm write:operation-pins`; it then needs no row here.
// The type refuses a declared verb here, so a record left behind cannot
// replace the declared one.
const HAND_WRITTEN_ADMISSION: AdmissionTable<Exclude<CliVerb, DeclaredVerb | DeclaredWriteVerb>> = {
  // Reads. Account deletion is the account's, not a workspace's.
  accountDeletePreview: { share: "anywhere" },
  accountDelete: { share: "anywhere", ownerOnly: true },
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
  fileList: { share: "standalone" },
  documentRead: { share: "anywhere", receivedCanvas: true },
  workspaceStatus: { share: "anywhere" },
  automationList: { share: "anywhere" },
  // These act on the paths they name, which the path rules check.
  collectionSetFields: { share: "anywhere", readOnly: { refuse: "collection", joined: "runs" } },
  collectionCreateRecord: { share: "anywhere", readOnly: { refuse: "collection", joined: "runs" } },
  fileWrite: { share: "anywhere", readOnly: { refuse: "file" }, receivedCanvas: true },
  fileDuplicate: { share: "anywhere", readOnly: { refuse: "file" } },
  fileMove: { share: "anywhere", readOnly: { refuse: "file" } },
  fileDelete: { share: "anywhere", readOnly: { refuse: "file" } },
  documentEdit: {
    share: "anywhere",
    readOnly: { refuse: "document", joined: "runs" },
    receivedCanvas: true,
  },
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
      isReceivedListRequest(request.args.request)
        ? "standalone"
        : DATASET_PATH_FIELDS.some((field) => field in request.args.request)
          ? "anywhere"
          : "owner",
    ownerOnly: (request) => OWNER_ONLY_DATASET.has(request.args.request.action),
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
    ownerOnly: ({ args: { request } }) =>
      OWNER_ONLY_APP.has(request.action) ||
      (request.action === "list" && request.canvasGrantId !== undefined),
    roomBuild: (request) => ROOM_BUILD_ACTIONS.has(request.args.request.action),
  },
  stopSync: ownerOnly,
  shareCopy: ownerOnly,
  shareAgents: { share: "owner" },
  shareDisconnect: ownerOnly,
  shareCanvas: ownerOnly,
  shareLevel: ownerOnly,
  shareEnd: ownerOnly,
  keptCopies: { share: "owner" },
  saveKeptCopy: { share: "owner" },
  keepOutsideChange: { share: "owner" },
  retainedCopies: { share: "owner" },
  deleteRetainedCopies: ownerOnly,
  // Undo deletes the responses.
  ownerAppResponses: {
    share: "owner",
    ownerOnly: (request) => request.args.request.action === "undo",
  },
  groupCreate: { share: "chat", readOnly: chatWrite },
  post: { share: "chat", readOnly: chatWrite },
  reply: { share: "chat", readOnly: chatWrite },
  nothingToReport: { share: "chat", readOnly: { refuse: "chat" } },
  react: { share: "chat", readOnly: chatWrite },
  // MCP's delete is for you and agents you run. Asking for the rule only ever
  // refuses more.
  chatDelete: {
    share: "chat",
    ownerOnly: (request) => request.args.ownerOnly === true,
    readOnly: chatWrite,
  },
  fileChatStart: { share: "chat", readOnly: chatWrite },
  // It writes the chat out of the workspace, to any folder.
  export: { share: "chat", ownerOnly: true, readOnly: { refuse: "chat", joined: "export" } },
  watch: {
    share: "chat",
    agentsOnly: "Chat watch is for agents. Use chat inbox for your unread threads.",
    readOnly: { refuse: "chat", joined: "watch" },
  },
  canvasPlace: { share: "owner", readOnly: { refuse: "file", joined: "owner" } },
  browser: { share: "owner", readOnly: { refuse: "file", joined: "owner" } },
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
  discardProtectedCopy: { share: { answer: keptCopiesUnavailable() }, ownerOnly: true },
  liveDocuments: { share: liveDocumentsInOwner },
  liveStop: { share: liveDocumentsInOwner },
  documentHeld: { share: { answer: heldChangesUnavailable() } },
  historyOperation: { share: { answer: historyInOwner } },
  // Every refused Undo carries a refusal.
  historyUndo: { share: { answer: { ...historyInOwner, refusal: { code: "unexplained" } } } },
  versionList: versionsInOwner,
  versionCompare: versionsInOwner,
  versionConflicts: versionsInOwner,
  versionSwitch: versionsInOwner,
  versionMerge: versionsInOwner,
  versionUpdate: versionsInOwner,
  versionArchive: versionsInOwner,
  versionResolve: versionsInOwner,
};

// A declared read or write names its rules on its declaration. One that gives
// its own answer from a received share keeps it here, and the type requires each.
type OwnAnswerVerb =
  | {
      [
        Verb in DeclaredVerb
      ]: (typeof DECLARED_VERBS)[Verb]["admission"]["receivedShare"] extends "own-answer"
        ? Verb
        : never;
    }[DeclaredVerb]
  | {
      [
        Verb in DeclaredWriteVerb
      ]: DeclaredWriteOf<Verb>["socket"]["admission"]["receivedShare"] extends "own-answer"
        ? Verb
        : never;
    }[DeclaredWriteVerb];
const DECLARED_OWN_ANSWERS: { readonly [Verb in OwnAnswerVerb]: { answer: unknown } } = {
  linksConnections: { answer: SHARE_OMITTED_CONNECTIONS },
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
function declaredAdmission(
  verb: string,
  admission: ReadAdmission & { ownerOnly?: true },
): VerbAdmission<CliRequest> {
  return {
    ...(admission.ownerOnly && { ownerOnly: true }),
    share:
      admission.receivedShare === "own-answer"
        ? DECLARED_OWN_ANSWERS[verb as OwnAnswerVerb]
        : admission.receivedShare,
    readOnly:
      admission.readOnlyWorkspace === "handler-decides"
        ? undefined
        : { refuse: READ_ONLY_KIND[admission.readOnlyWorkspace] },
  };
}

export const SOCKET_ADMISSION: AdmissionTable<CliVerb> = {
  ...HAND_WRITTEN_ADMISSION,
  ...mapNamed(DECLARED_VERBS, ({ cli, admission }) => declaredAdmission(cli.verb, admission)),
  ...mapNamed(DECLARED_WRITES, ({ socket }) => declaredAdmission(socket.verb, socket.admission)),
};

function admissionOf(request: CliRequest) {
  const record = SOCKET_ADMISSION[request.verb] as VerbAdmission<CliRequest>;
  return {
    share: typeof record.share === "function" ? record.share(request) : record.share,
    readOnly: typeof record.readOnly === "function" ? record.readOnly(request) : record.readOnly,
    receivedCanvas: record.receivedCanvas === true,
    agentsOnly: record.agentsOnly,
    ownerOnly:
      (typeof record.ownerOnly === "function" ? record.ownerOnly(request) : record.ownerOnly) ===
      true,
    roomBuild:
      (typeof record.roomBuild === "function" ? record.roomBuild(request) : record.roomBuild) ===
      true,
  };
}

export type AdmittedCall =
  // The verb's own answer from a received share, given instead of running it.
  | { at: "refused"; answer: unknown }
  // `workspace` is the caller's registry entry when the received-share rule
  // looked it up (update verbs), else null.
  // `runIn` is the workspace of the run dohc started, when that is who calls.
  | {
      at: "device";
      request: DeviceRequest;
      workspace: CliRegistryWorkspace | null;
      runIn?: string;
    }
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
  caller: { runSecret?: string; agentSecret?: string; workspaceId?: string; signal?: AbortSignal },
  options: CliServerOptions,
): Promise<AdmittedCall> {
  // The prefix outlives the process. A late call must never become an ordinary CLI call.
  let ask: import("../agents/privateAsk").AskCaller | undefined;
  if (caller.runSecret?.startsWith("ask-")) {
    ask = options.privateAsk?.(caller.runSecret);
    if (
      !ask ||
      caller.agentSecret ||
      (caller.workspaceId && caller.workspaceId !== ask.workspaceId)
    )
      throw new CliCommandError("This private request is no longer available.");
    if (
      request.verb !== "documentRead" &&
      request.verb !== "documentEdit" &&
      request.verb !== "dataset"
    )
      throw new CliCommandError("This tool is unavailable in a private request.");
  }
  // Undefined until looked up; null outside every workspace.
  let workspace: CliRegistryWorkspace | null | undefined;
  const workspaceId = ask?.workspaceId ?? caller.workspaceId;
  if (workspaceId !== undefined) {
    workspace = await namedWorkspace(workspaceId, options);
    request.args.cwd = workspace.rootPath;
    await ask?.check(request);
  }
  const admission = admissionOf(request);
  if (admission.share !== "anywhere") {
    workspace ??= await resolveCliWorkspace(request.args.cwd, options.listWorkspaces());
    if (await isInReceivedShare(request.args.cwd, workspace)) {
      if (admission.share === "owner" || admission.share === "standalone")
        throw new CliCommandError(OWNER_COMMAND_IN_RECEIVED_SHARE);
      if (admission.share === "chat") throw new CliCommandError(CHAT_IN_RECEIVED_SHARE);
      return { at: "refused", answer: admission.share.answer };
    }
  }
  if (admission.agentsOnly !== undefined) {
    if (request.args.actor !== "agent") throw new CliCommandError(admission.agentsOnly);
    // A wait stops here when its caller has already gone.
    caller.signal?.throwIfAborted();
  }
  if (isDeviceRequest(request)) {
    await proveAgentYouRun(request, caller.agentSecret, options);
    let runIn: string | undefined;
    if (admission.ownerOnly) {
      const callerRun =
        caller.runSecret === undefined ? null : options.agentRunBySecret(caller.runSecret);
      // A device command has no home, so a live run anywhere proves its caller.
      refuseRoomAndAutomation(
        {
          connected: request.args.agentId !== undefined,
          callerRun: callerRun?.run,
          ended: caller.runSecret !== undefined && callerRun === null,
          proven: callerRun !== null,
        },
        options,
      );
      if (callerRun) {
        runIn = options.agentRunWorkspace(callerRun.run.agentRunId);
        if (runIn === undefined) throw new CliCommandError(ENDED_RUN);
      }
    }
    return {
      at: "device",
      request,
      workspace: workspace ?? null,
      ...(runIn !== undefined && { runIn }),
    };
  }
  if (workspace === undefined)
    workspace = await resolveCliWorkspace(request.args.cwd, options.listWorkspaces());
  if (!workspace) throw new CliCommandError("not inside a dohc workspace");
  const found = workspace;
  const onCanvas = admission.receivedCanvas && found.readOnly && !!found.canvasShareId;
  if (onCanvas) admission.readOnly = undefined;
  if (onCanvas || (admission.share === "standalone" && found.readOnly)) {
    if (found.joined) throw new CliCommandError(OWNER_COMMAND_IN_RECEIVED_SHARE);
    // A personal profile is never a run dispatched by a Room or an automation.
    if (!ask && caller.runSecret !== undefined)
      throw new CliCommandError("Open this shared canvas with an agent you run.");
    if (!ask) admission.ownerOnly = true;
  }
  if (isDeclaredRequest(request)) {
    // A read with a read-only rule is refused by that rule when it opens, after
    // the caller's checks, as a workspace verb is. A window read runs without
    // opening the workspace, so an owner's one is refused here; the socket's
    // own reader opens it first and decides.
    if (
      found.readOnly &&
      admission.share === "owner" &&
      !admission.readOnly &&
      isWindowReadVerb(request.verb)
    )
      throw new CliCommandError(OWNER_COMMAND_IN_RECEIVED_SHARE);
    // A window read runs without opening, so its caller is checked here too.
    await proveAgentYouRun(request, caller.agentSecret, options);
    if (admission.ownerOnly)
      refuseRoomAndAutomation(
        ownerOnlyCaller(
          options.agentRunSlot(found.workspaceId),
          request.args.agentId !== undefined,
          caller.runSecret,
          options,
        ),
        options,
      );
    return {
      at: "registry",
      request,
      workspace: found,
      open: () => openForCaller(request, found, admission, caller, options),
    };
  }
  const context = await openForCaller(request, found, admission, ask ? { ask } : caller, options);
  ask?.assertCurrent();
  return { at: "workspace", request, context };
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
): Promise<boolean> {
  if (!workspace) return false;
  // Needs the native realpath: the folder's real name, as the system reports it.
  const root = await realpath(workspace.rootPath);
  const folder = await pathUnderRoot(root, await realpath(cwd));
  return folder !== null && isSharedWithMePath(relative(root, folder).split(sep).join("/"));
}

const OWNER_ONLY_REFUSAL =
  "A Room's agent or an automation can't use owner-only commands. Run it yourself or ask an agent you run.";
const UNPROVEN_REFUSAL =
  "While a Room run or an automation is working on this computer, dohc can't tell who is asking. Ask an agent you run, or try again after it ends.";
const PRIVATE_QUESTION_REFUSAL =
  "While your agent answers a private question on this computer, dohc can't tell who is asking. Ask an agent you run, or try again after it ends.";

// Owner-only commands are for you and agents you run. A Room's agent and an
// automation work for others too, so neither runs one, in any home. While
// either works on this computer, or your agent answers a private question,
// dohc can't tell a person from them, so only a run that proves it is neither,
// or an agent you run, gets through.
interface OwnerOnlyCaller {
  // An agent you run, proven by its secret.
  connected: boolean;
  // The live run the caller's run secret names, in any home.
  callerRun?: { room?: unknown; depth: number };
  // The caller sent a run secret that names no live run.
  ended: boolean;
  // The caller proves it is the run that holds the home it works in.
  proven: boolean;
  // A Room run or an automation held that home when the request arrived.
  busyHere?: boolean;
}
function refuseRoomAndAutomation(caller: OwnerOnlyCaller, options: CliServerOptions): void {
  if (caller.ended) throw new CliCommandError(ENDED_RUN);
  if (isRoomOrAutomationRun(caller.callerRun)) throw new CliCommandError(OWNER_ONLY_REFUSAL);
  if (caller.proven || caller.connected) return;
  if (caller.busyHere || options.anyRoomOrAutomationRun())
    throw new CliCommandError(UNPROVEN_REFUSAL);
  if (options.anyPrivateQuestion()) throw new CliCommandError(PRIVATE_QUESTION_REFUSAL);
}

// `slot` holds the home the caller works in.
function ownerOnlyCaller(
  slot: AgentRunSlot,
  connected: boolean,
  runSecret: string | undefined,
  options: CliServerOptions,
): OwnerOnlyCaller {
  const callerSlot = runSecret === undefined ? null : options.agentRunBySecret(runSecret);
  return {
    connected,
    callerRun: callerSlot?.run,
    ended: runSecret !== undefined && callerSlot === null,
    proven: !connected && provenRun(slot, runSecret) !== undefined,
    busyHere: isRoomOrAutomationRun(slot?.run),
  };
}

// The owner-only rule, for a command that is owner-only in some workspaces only.
export function refuseOwnerOnlyIn(context: CliWorkspaceContext, options: CliServerOptions): void {
  refuseRoomAndAutomation(
    {
      connected: !!context.connected,
      callerRun: context.callerRun,
      ended: !!context.unmatchedRunSecret,
      proven: context.run !== undefined,
      busyHere: !!context.inRoomRun,
    },
    options,
  );
}

// An agent you run proves who it is with the secret Settings › Agents gave it.
// A caller naming an agent you run is an agent, not a run. `find` looks the
// agent up before its secret is checked, and its result is returned.
async function proveAgentYouRun<Found>(
  request: CliRequest,
  agentSecret: string | undefined,
  options: CliServerOptions,
  find?: (agentId: string) => Promise<Found>,
): Promise<Found | undefined> {
  const { agentId } = request.args;
  if (agentId === undefined) return undefined;
  if (request.args.actor !== "agent")
    throw new CliCommandError(
      'Only an agent works as an agent you run. Send actor "agent" with its id.',
    );
  if ("runId" in request.args && request.args.runId)
    throw new CliCommandError("An agent you run is not a run. Send its id without a run id.");
  const found = await find?.(agentId);
  const given = agentSecret === undefined ? null : secretHash(agentSecret);
  const { hashes, thread } = await options.agentSecretHashes(agentId);
  if (given === null || !hashes.some((hash) => tokenMatches(hash, given)))
    throw new CliCommandError(
      // A thread's secret lasts until dohc quits.
      thread
        ? "dohc restarted. Ask again in the thread."
        : "dohc can't confirm this is an agent you run. Reconnect this agent in Settings › Agents.",
    );
  return found;
}

async function openForCaller(
  request: CliRequest,
  workspace: CliRegistryWorkspace,
  admission: { readOnly?: ReadOnlyRule; ownerOnly: boolean; roomBuild: boolean },
  caller: {
    runSecret?: string;
    agentSecret?: string;
    ask?: import("../agents/privateAsk").AskCaller;
  },
  options: CliServerOptions,
): Promise<CliWorkspaceContext> {
  const { readOnly } = admission;
  const { runSecret } = caller;
  // An agent you run is named once, here. A person is never one, and a run
  // never names one.
  const connected =
    (await proveAgentYouRun(request, caller.agentSecret, options, async (agentId) => {
      const agent = await options.connectedAgent(workspace.workspaceId, agentId);
      if (!agent) throw new CliCommandError("No agent you run has this id in Settings › Agents.");
      return agent;
    })) ?? null;
  if (connected && !connected.handle)
    throw new CliCommandError(
      "Give this agent a name with a letter or digit in Settings › Agents, so @ can reach it.",
    );
  // The run slot is read once: the request writes as the run it was
  // admitted in, even if the run ends before it finishes.
  const slot = caller.ask ? null : options.agentRunSlot(workspace.workspaceId);
  // An agent you run is never part of a run, even one whose secret it holds.
  const run = caller.ask
    ? { agentId: caller.ask.agentId, runId: null }
    : connected
      ? undefined
      : provenRun(slot, runSecret);
  const callerSlot =
    run !== undefined ? slot : runSecret === undefined ? null : options.agentRunBySecret(runSecret);
  const chainedRun = (callerSlot?.run.depth ?? 0) > 0;
  // An automation's agent replies in the thread that woke it (cliServer.ts).
  if (chainedRun && CHAINED_CHAT_WRITES.has(request.verb))
    throw new CliCommandError("An automation's agent replies only in the thread that woke it.");
  if ("runId" in request.args && request.args.runId) {
    const runWorkspaceId = options.agentRunWorkspace(request.args.runId);
    // A run id is only a claim unless the request proves it is that run.
    if (runWorkspaceId === undefined || !provenRun(options.agentRunSlot(runWorkspaceId), runSecret))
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
  // A Room's own run builds its app in its home.
  const roomBuild =
    admission.roomBuild && run !== undefined && !!slot?.run.room && slot.run.depth === 0;
  const ownerOnly = ownerOnlyCaller(slot, !!connected, runSecret, options);
  // Checked before opening, which can wait, so a run that ends meanwhile still
  // counts, and again after, so one that starts meanwhile counts too.
  const refuseOwnerOnly = () =>
    admission.ownerOnly && !roomBuild && refuseRoomAndAutomation(ownerOnly, options);
  refuseOwnerOnly();
  const opened = await options.openWorkspace(workspace, caller.ask);
  refuseOwnerOnly();
  // Opening waits for the first account load, so the person is read after it.
  const writer = admitWriter({
    claim: request.args.actor,
    connected: connected ?? undefined,
    run,
    slot,
    personId: options.localPersonId(),
    runSecret: runSecret !== undefined,
  });
  // While a Room's run works in any home on this computer, every Room in every
  // home reads as a Room's run may read it, for every caller, including agents
  // you run. Without the rule for which messages that is, a Room reads as empty.
  let own: ReturnType<NonNullable<CliServerOptions["ownRoomMessage"]>> | undefined;
  const roomReads =
    options.anyRoomRun() &&
    roomRunReads(
      opened.store,
      workspace.workspaceId,
      (message) =>
        (own ??= options.ownRoomMessage?.(workspace.workspaceId) ?? (() => false))(message),
      () => options.roomHome?.(workspace.workspaceId) ?? null,
    );
  const readStore = roomReads ? roomReads.store : opened.store;
  // An agent takes part in a Room only while it is private.
  const rooms =
    writer.actor === "agent"
      ? agentRooms(
          opened.store,
          workspace.workspaceId,
          () => options.roomHome?.(workspace.workspaceId) ?? null,
          {
            ...(writer.agent.room && { own: writer.agent.room }),
            relist: () => options.relistRoom?.(workspace.workspaceId),
          },
        )
      : undefined;
  const context = {
    ...opened,
    ...(roomReads && { store: readStore, roomReads }),
    ...(rooms && { store: withoutSharedRoomRequests(readStore, rooms), agentRooms: rooms }),
    writer,
    ...(connected && { connected }),
    inRoomRun: !!slot?.run.room,
    ...(chainedRun && { chainedRun: true }),
    ...(callerSlot && { callerRun: callerSlot.run }),
    ...(runSecret !== undefined && callerSlot === null && { unmatchedRunSecret: true }),
  };
  return run === undefined ? context : { ...context, run };
}

/** A Room's run, or one an automation started. */
export function isRoomOrAutomationRun(run?: { room?: unknown; depth: number }): boolean {
  return !!run && (!!run.room || run.depth > 0);
}

// The run dohc dispatched in the slot, when the request carries its secret.
function provenRun(slot: AgentRunSlot, runSecret: string | undefined): CliRunCaller | undefined {
  if (!slot || slot.secret === null || runSecret === undefined) return undefined;
  if (!tokenMatches(slot.secret, runSecret)) return undefined;
  // The engine reads the run's agent from its record. A self-test has none.
  return {
    agentId: slot.run.agentId,
    runId: slot.run.dispatch === "run" ? slot.run.agentRunId : null,
  };
}

export function cliPathRejected(reason: string, path: string) {
  return { ok: false as const, reason: `path rejected (${reason}): ${path}` };
}

// A failure whose reason never names a host path. Node's own messages name
// absolute paths, so a system error becomes `failed` and its code; dohc's own
// refusals, which name paths as the caller spelled them, pass through.
export function pathFreeFailure(error: unknown, failed: string) {
  const system = error instanceof Error && "syscall" in error && "code" in error;
  const reason = system
    ? `${failed} (${String(error.code)}). Check the path, then try again.`
    : error instanceof Error &&
        !/(?:[A-Za-z]:[\\/]|\\\\|(?<![\p{L}\p{N}_./\\-])\/)/u.test(error.message)
      ? error.message
      : failed;
  return { ok: false as const, reason };
}

export function refusePathColon(path: string): void {
  const segments = isAbsolute(path) ? path.replace(/^[A-Za-z]:[\\/]/, "") : path;
  if (segments.includes(":")) throw new CliCommandError(`path rejected (colon): ${path}`);
}

const REQUEST_PATH_FIELDS = [
  "fromPath",
  "toPath",
  "path",
  "recordPath",
  "collectionPath",
  "datasetPath",
  "descriptorPath",
  "migrationPath",
  "sourcePath",
  "savePath",
  "appRoot",
  "outDir",
  "schemaPath",
  "operationsPath",
];
// The socket rebases a path from the caller's folder, and checks it, by the
// verb's rule in PATH_RULES. A declared write has no entry there, so its input
// names a path only as its path rule's `path`.
for (const { socket } of Object.values<DeclaredWrite>(DECLARED_WRITES)) {
  const rebased = socket.admission.paths === "rebases-path" ? "path" : undefined;
  const field = REQUEST_PATH_FIELDS.find(
    (path) => path !== rebased && Object.hasOwn(socket.input.shape, path),
  );
  if (field)
    throw new Error(
      `${socket.verb} input names ${field}. The socket rebases only the path of a write whose path rule says so.`,
    );
  if (rebased && !Object.hasOwn(socket.input.shape, rebased))
    throw new Error(`${socket.verb} rebases a path its input does not name.`);
}

function validateRequestPathSpellings(request: CliRequest): void {
  const fields = REQUEST_PATH_FIELDS;
  const check = (value: object) => {
    for (const [key, path] of Object.entries(value)) {
      if (fields.includes(key) && typeof path === "string") refusePathColon(path);
      if (key === "attachments" && Array.isArray(path)) path.forEach(refusePathColon);
    }
  };
  check(request.args);
  if (request.verb === "dataset" || request.verb === "appPublication") {
    check(request.args.request);
    if (request.verb === "dataset" && request.args.request.action === "create")
      check(request.args.request.definition);
  }
  if (request.verb === "collectionQuery" && request.args.cursor) check(request.args.cursor);
}

type CliPathMode = "read" | "write" | "materialize";

export function isSecretPath(path: string): boolean {
  return classifyEngineFilePathForRead(path, process.platform).kind === "secret";
}

// Validate the caller spelling before rebasing, then validate workspace authority.
export async function callerPaths(context: Pick<CliWorkspaceContext, "rootPath">, cwd: string) {
  const root = await realpath(context.rootPath);
  // The cwd under the workspace's own spelling, so every rebased path is too.
  const folder = await pathUnderRoot(root, await realpath(cwd));
  if (folder === null) throw new CliCommandError("not inside a dohc workspace");
  const known = new Map<string, string>();
  const workspacePath = (path: string) => isInside(root, resolve(root, path));
  const callerPath = (path: string) =>
    workspacePath(path) ? relative(folder, resolve(root, path)).split(sep).join("/") || "." : path;
  const escapePattern = (path: string) => path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const validate = (path: string, mode: CliPathMode) =>
    mode === "write"
      ? validateUserWritePath(path)
      : mode === "materialize"
        ? validateUserMaterializePath(path, { platform: process.platform })
        : validateUserReadPath(path, { platform: process.platform });
  return {
    rebase(path: string, mode: CliPathMode): string {
      const supplied = validate(path, mode);
      if (!supplied.ok) throw new CliCommandError(cliPathRejected(supplied.reason, path).reason);
      const rebased = relative(root, resolve(folder, supplied.normalized)).split(sep).join("/");
      const checked = validate(rebased, mode);
      if (!checked.ok) throw new CliCommandError(cliPathRejected(checked.reason, path).reason);
      known.set(checked.normalized, supplied.normalized);
      known.set(resolve(root, checked.normalized), supplied.normalized);
      return checked.normalized;
    },
    recoveryPath(path: string, mode: CliPathMode): string {
      if (isAbsolute(path)) return path;
      const absolute = resolve(root, this.rebase(path, mode));
      known.set(absolute, path);
      return absolute;
    },
    exportPath(path: string): string {
      if (!isAbsolute(path)) throw new CliCommandError(`savePath must be absolute: ${path}`);
      return path;
    },
    result(value: unknown, changeSnapshots = false): unknown {
      const paths = new Set([
        "fromPath",
        "toPath",
        "path",
        "recordPath",
        "collectionPath",
        "datasetPath",
        "savedPath",
        "appRoot",
        "pathHint",
        "linkedPathHint",
        "schemaPath",
        "operationsPath",
        "copyPath",
        "packagePath",
        "folder",
        "sharedFile",
      ]);
      const lists = new Set([
        "paths",
        "sourcePaths",
        "datasetPaths",
        "created",
        "written",
        "deleted",
        "withoutHistory",
      ]);
      const data = new Set([
        "values",
        "fields",
        "kept",
        "input",
        "result",
        "definitions",
        "value",
        "previous",
        "next",
        "sortValues",
        "validation",
        "reasons",
        "default",
        "before",
        "after",
        "key",
        "recordId",
        "planned",
        "current",
        "undo",
      ]);
      if (changeSnapshots) {
        data.delete("before");
        data.delete("after");
      }
      const collect = (entry: unknown, key = ""): void => {
        if (
          typeof entry === "string" &&
          (paths.has(key) || lists.has(key)) &&
          workspacePath(entry)
        ) {
          known.set(entry, callerPath(entry));
          known.set(resolve(root, entry), callerPath(entry));
        } else if (Array.isArray(entry)) entry.forEach((item) => collect(item, key));
        else if (entry !== null && typeof entry === "object") {
          for (const [name, item] of Object.entries(entry))
            if (!data.has(name)) collect(item, name);
        }
      };
      collect(value);
      const text = (line: string) => {
        const names = [...known.keys()]
          .filter((path) => root !== folder || !isAbsolute(path))
          .sort((a, b) => b.length - a.length)
          .map((path) => escapePattern(path));
        const prefix = relative(root, folder).split(sep).join("/") + "/";
        // A port can mention another source file beside the requested descriptor.
        const anchors =
          root === folder ? [] : [prefix, root + sep, root.split(sep).join("/") + "/"];
        const pathsInText = anchors.map((path) => escapePattern(path) + "[^\\s\"'<>()]+");
        const pattern = [...names, ...pathsInText].join("|");
        if (!pattern) return line;
        return line.replace(
          new RegExp(`(?<![\\p{L}\\p{N}_./\\\\-])(?:${pattern})(?![\\p{L}\\p{N}_.\\\\-])`, "gu"),
          (path) => known.get(path) ?? callerPath(path),
        );
      };
      const map = (entry: unknown, key = ""): unknown => {
        if (typeof entry === "string") {
          if (paths.has(key) || lists.has(key)) return callerPath(entry);
          if (
            [
              "reason",
              "message",
              "warning",
              "instruction",
              "sourceError",
              "error",
              "body",
            ].includes(key)
          )
            return text(entry);
          return entry;
        }
        if (Array.isArray(entry)) return entry.map((item) => map(item, key));
        if (entry !== null && typeof entry === "object")
          return Object.fromEntries(
            Object.entries(entry).map(([name, item]) => [
              name,
              data.has(name) ? item : map(item, name),
            ]),
          );
        return entry;
      };
      return map(value);
    },
  };
}

type CallerPaths = Awaited<ReturnType<typeof callerPaths>>;

// How a verb reads its paths from the caller's folder, rebased onto the
// workspace root. Its answer names them as the caller spelled them.
// `share` says whether the workspace is a joined one, and whether it builds Personal apps.
type PathRule<Request> = (
  request: Request,
  paths: CallerPaths,
  share: { joined?: boolean; personalApps?: boolean },
) => Request;

const answerOnly = <Request>(request: Request) => request;
const at =
  <Field extends string>(field: Field, mode: CliPathMode) =>
  <Request extends { args: { [F in Field]: string } }>(request: Request, paths: CallerPaths) => ({
    ...request,
    args: { ...request.args, [field]: paths.rebase(request.args[field], mode) },
  });
const atCollection = at("collectionPath", "read");

const PATH_RULES: {
  readonly [V in Exclude<CliVerb, DeclaredWriteVerb>]?: PathRule<Extract<CliRequest, { verb: V }>>;
} = {
  // Keep takes its path from the caller's folder, so list from there too.
  outsideChanges: answerOnly,
  linksWork: answerOnly,
  secretList: answerOnly,
  drawingRead: (request, paths) => {
    const read = at("path", "read")(request, paths);
    if (isSecretPath(read.args.path)) throw new CliCommandError(SECRET_READ_DENIED_REASON);
    return read;
  },
  link: (request, paths) => {
    const target = request.args.target;
    return target.kind === "path"
      ? {
          ...request,
          args: { ...request.args, target: { ...target, path: paths.rebase(target.path, "read") } },
        }
      : request;
  },
  moment: answerOnly,
  moments: answerOnly,
  fileChats: at("path", "read"),
  fileChatStart: at("path", "read"),
  documentRead: at("path", "read"),
  documentHeld: at("path", "read"),
  heldNoteChange: at("path", "write"),
  documentEdit: at("path", "write"),
  documentCreate: at("path", "materialize"),
  collectionQuery: (request, paths) => ({
    ...request,
    args: {
      ...request.args,
      collectionPath: paths.rebase(request.args.collectionPath, "read"),
      ...(request.args.cursor
        ? {
            cursor: {
              ...request.args.cursor,
              recordPath: paths.rebase(request.args.cursor.recordPath, "read"),
            },
          }
        : {}),
    },
  }),
  collectionRecord: atCollection,
  collectionSetFields: at("recordPath", "write"),
  collectionCreateRecord: atCollection,
  automationList: atCollection,
  automationSwitch: atCollection,
  automationRuns: atCollection,
  automationRun: atCollection,
  automationRetry: atCollection,
  automationButtons: atCollection,
  automationPress: atCollection,
  dataset: (request, paths) => {
    const translated = { ...request.args.request };
    if ("datasetPath" in translated)
      translated.datasetPath = paths.rebase(translated.datasetPath, "read");
    if ("descriptorPath" in translated)
      translated.descriptorPath = paths.rebase(translated.descriptorPath, "read");
    if (
      "migrationPath" in translated &&
      translated.migrationPath !== null &&
      translated.migrationPath !== undefined
    )
      translated.migrationPath = paths.rebase(translated.migrationPath, "read");
    if ("sourcePath" in translated && translated.sourcePath !== undefined)
      translated.sourcePath = paths.recoveryPath(translated.sourcePath, "read");
    if ("savePath" in translated && translated.savePath !== undefined)
      translated.savePath = paths.exportPath(translated.savePath);
    if ("appRoot" in translated)
      translated.appRoot = paths.rebase(translated.appRoot, "materialize");
    if (translated.action === "create")
      translated.definition = {
        ...translated.definition,
        schemaPath: paths.rebase(translated.definition.schemaPath, "read"),
        operationsPath: paths.rebase(translated.definition.operationsPath, "read"),
      };
    return { ...request, args: { ...request.args, request: translated } };
  },
  keptCopies: answerOnly,
  saveKeptCopy: answerOnly,
  discardProtectedCopy: answerOnly,
  liveKeptEdits: answerOnly,
  saveRecoveryCopy: at("path", "write"),
  retryKeptEdits: at("path", "write"),
  stopAgain: at("path", "write"),
  keepOutsideChange: at("path", "write"),
  liveDocuments: answerOnly,
  liveStop: at("path", "write"),
  fileWrite: (request, paths) => ({
    ...request,
    args: {
      ...request.args,
      files: request.args.files.map((file) => ({
        ...file,
        path: paths.rebase(file.path, "materialize"),
      })),
    },
  }),
  fileMove: (request, paths) => ({
    ...request,
    args: {
      ...request.args,
      fromPath: paths.rebase(request.args.fromPath, "materialize"),
      toPath: paths.rebase(request.args.toPath, "materialize"),
    },
  }),
  fileDelete: at("path", "materialize"),
  fileDuplicate: (request, paths) => {
    const duplicate = at("path", "materialize")(request, paths);
    if (isSecretPath(duplicate.args.path))
      throw new CliCommandError("History cannot record secret files. Choose another file.");
    return duplicate;
  },
  appPublication: (request, paths, share) => {
    const input = request.args.request;
    return {
      ...request,
      args: {
        ...request.args,
        request:
          // A Personal app is named from the Personal app folder, not the caller's.
          "appRoot" in input &&
          typeof input.appRoot === "string" &&
          !share.joined &&
          !(share.personalApps && isPersonalAppRequest(input))
            ? {
                ...input,
                appRoot: paths.rebase(input.appRoot, "read"),
                ...(input.action === "createLink" && input.paths
                  ? { paths: input.paths.map((path) => paths.rebase(path, "read")) }
                  : {}),
                ...(input.action === "stage" && input.migrations
                  ? {
                      migrations: Object.fromEntries(
                        Object.entries(input.migrations).map(([key, filePath]) => [
                          key.includes("/") || key.endsWith(".json")
                            ? paths.rebase(key, "read")
                            : key,
                          paths.rebase(filePath, "read"),
                        ]),
                      ),
                    }
                  : {}),
              }
            : input,
      },
    };
  },
};

// A declared write names its path rule on its declaration.
export function pathRuleOf(request: CliRequest): PathRule<CliRequest> | undefined {
  if (!isDeclaredWriteVerb(request.verb))
    return PATH_RULES[request.verb] as PathRule<CliRequest> | undefined;
  const rule = DECLARED_WRITES[request.verb].socket.admission.paths;
  if (rule === "none") return undefined;
  return rule === "rebases-path" ? (at("path", "write") as PathRule<CliRequest>) : answerOnly;
}

// Runs a request admitted to the opened workspace with its paths read from the
// caller's folder, and names the paths in its answer as the caller would. A
// path the workspace refuses answers in the verb's own refusal shape.
export async function withCallerPaths(
  request: CliRequest,
  context: CliWorkspaceContext,
  run: (request: CliRequest) => Promise<unknown>,
): Promise<unknown> {
  // An object named by its path reads it from the caller's folder, with no
  // spelling check or answer naming.
  if (request.verb === "accessObject") {
    const ref = request.args.ref;
    if (ref.kind !== "path") return run(request);
    const paths = await callerPaths(context, request.args.cwd);
    return run({
      ...request,
      args: { ...request.args, ref: { ...ref, path: paths.rebase(ref.path, "read") } },
    });
  }
  const rule = pathRuleOf(request);
  if (!rule) {
    validateRequestPathSpellings(request);
    return run(request);
  }
  let paths: CallerPaths;
  try {
    paths = await callerPaths(context, request.args.cwd);
  } catch (error) {
    const change = { fileMove: "move", fileDuplicate: "duplicate", fileDelete: "delete" };
    if (!Object.hasOwn(change, request.verb)) throw error;
    const verb = request.verb as keyof typeof change;
    return pathFreeFailure(error, `dohc could not ${change[verb]} the file.`);
  }
  let rebased: CliRequest;
  try {
    validateRequestPathSpellings(request);
    rebased = rule(request, paths, context);
  } catch (error) {
    const reason = error instanceof Error ? error.message : "path rejected";
    if (request.verb === "moments" || request.verb === "appPublication" || request.verb === "link")
      throw new CliCommandError(reason);
    if (request.verb === "fileWrite") return { ok: false, written: [], reason };
    return request.verb === "dataset"
      ? { kind: "refused", code: "path_rejected", message: reason }
      : { ok: false, reason };
  }
  try {
    const result = parseCliResult(request.verb, await run(rebased));
    return request.verb === "appPublication" &&
      (context.joined || (context.personalApps && isPersonalAppRequest(request.args.request)))
      ? result
      : paths.result(result, request.verb === "moment");
  } catch (error) {
    const workspacePaths = error instanceof DatasetSchemaChangeError ? error.workspacePaths : [];
    const mapped = paths.result({
      error: error instanceof Error ? error.message : "request failed",
      paths: workspacePaths,
    });
    if (
      mapped !== null &&
      typeof mapped === "object" &&
      "error" in mapped &&
      typeof mapped.error === "string"
    )
      throw new CliCommandError(mapped.error);
    throw error;
  }
}

// What a running agent may not do, side by side:
// - ownerSetup and non-restarting update (check/download) allow owner Room
//   agents (depth 0) and external agents in owned workspaces even while runs
//   are active elsewhere, refusing only automation-chained runs (depth > 0,
//   which also run read-only without shell).
// - updateRestart quits dohc, so it stays blocked from inside any run or while
//   any agent run is active on this computer.
// - applyRun and undoRun mutate workspace files under single-workspace capture
//   attribution, so they stay blocked while a run holds this workspace's slot.
export const AGENT_RUN_REFUSED = {
  ownerSetup:
    "Automation-chained agent runs can't set up incoming webhooks or the automation host.",
  update: "Automation-chained agent runs can't check for or download dohc updates.",
  updateRestart: "Agent runs can't restart dohc to update. Finish the active agent run first.",
  applyRun: "Finish the active agent run before applying a run's changes.",
  undoRun: "Finish the active agent run before undoing an agent run.",
} as const;

export function agentRunActive(
  rule: keyof typeof AGENT_RUN_REFUSED,
  caller: { run?: CliRunCaller; workspaceId?: string; runSecret?: string; chainedRun?: boolean },
  options: CliServerOptions,
): boolean {
  const { run, workspaceId, runSecret, chainedRun } = caller;
  if (rule === "ownerSetup" || rule === "update") {
    if (chainedRun) return true;
    return runSecret !== undefined && (options.agentRunBySecret(runSecret)?.run.depth ?? 0) > 0;
  }
  if (rule === "updateRestart") return runSecret !== undefined || options.anyAgentRun();
  if (run !== undefined) return true;
  // Any run in the slot but the runner's self-test outside a chain.
  const slot = workspaceId === undefined ? null : options.agentRunSlot(workspaceId);
  return slot !== null && (slot.run.dispatch !== "self-test" || slot.run.depth > 0);
}
