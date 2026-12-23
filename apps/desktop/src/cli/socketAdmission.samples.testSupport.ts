import type { CliRequest, CliVerb } from "@dohc/cli/protocol";

// A request's args without what the test adds: the caller's folder (cwd), and
// the actor unless a verb needs a specific one. A union of args stays a union.
type DistributiveOmit<Value, Key extends PropertyKey> = Value extends unknown
  ? Omit<Value, Key>
  : never;
type SampleArgs<Verb extends CliVerb> = DistributiveOmit<
  Extract<CliRequest, { verb: Verb }>["args"],
  "cwd" | "actor"
> & { actor?: "agent" | "human" };

const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const HEX64 = "a".repeat(64);
const OPERATION = `dohc-operation:${ID(1)}`;
const RECORD = "rec_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const REQUEST_ID = "req-1";
const WORKSPACE = "ws-1";
// "<abs>" stands for an absolute path on the machine running the test. The
// schema demands one here, and the test substitutes a real folder.
const ABS = "<abs>";

const datasetDefinition = {
  formatVersion: 1,
  datasetId: ID(1),
  name: "Equipment",
  schemaPath: "equipment/schema.sql",
  operationsPath: "equipment/actions.ts",
  tables: [
    {
      tableId: ID(2),
      name: "Equipment",
      sqlName: "equipment",
      primaryKey: "id",
      fields: [
        { fieldId: ID(3), name: "ID", sqlColumn: "id", type: "text", required: true, unique: true },
      ],
    },
  ],
  operations: [
    {
      operationId: ID(4),
      name: "list",
      label: "List equipment",
      tableId: ID(2),
      kind: "read",
      access: "owner",
      readOnly: true,
      fieldIds: [ID(3)],
    },
  ],
};

// One or more minimal requests per socket verb that cliRequestSchema accepts.
// A verb has several where its admission depends on what its args name. The
// test sends each with cwd, an actor (agent unless the sample names one) and,
// for a write that may name its run, the run id: no sample carries a runId.
export const SOCKET_SAMPLES: {
  readonly [Verb in CliVerb]: readonly [SampleArgs<Verb>, ...SampleArgs<Verb>[]];
} = {
  stopSync: [{}],

  // Declared reads.
  planUndoAgentRun: [{ agentRunId: "run-1" }],
  outsideChanges: [{}],
  chatLinks: [{ channelWireId: "chan-1" }, { group: "general" }],
  chatFileMentions: [{}, { subject: { path: "a.md" } }],
  drawingRead: [{ path: "plan.excalidraw" }],
  inboxList: [{}],
  linksEdges: [{}],
  linksConnections: [{}],
  linksWork: [{ references: ["A".repeat(43)] }],
  linksIn: [{ subject: { path: "a.md" } }, { subject: { objectId: "obj-1" } }],
  linksResolve: [{ source: "a.md", literals: [{ kind: "wikilink", literal: "b" }] }],
  memberAppsList: [{}],
  memberAppInspect: [{ publicationId: HEX64 }],
  memberAppSource: [{ publicationId: HEX64, path: "index.html" }],
  workspaceSearch: [
    { query: "tokyo" },
    { query: "tokyo", pathPrefix: "notes", collectionPath: "people" },
  ],

  // Declared writes.
  undoAgentRun: [{ agentRunId: "run-1", planToken: "plan-token" }],
  automationUseServer: [{ generation: 1 }],
  webhookCreate: [{ name: "Waitlist", collection: "people" }],
  webhookUpdate: [{ webhookId: "whk_0123456789abcdef", paused: true }],
  webhookRotate: [{ webhookId: "whk_0123456789abcdef" }],
  webhookDelete: [{ webhookId: "whk_0123456789abcdef" }],
  automationApply: [
    { path: "people", automation: "auto-1", run: "run-1", recordId: RECORD, field: "Status" },
  ],
  drawingCreate: [{ path: "plan.excalidraw" }],
  drawingEdit: [{ path: "plan.excalidraw" }],
  canvasUpdate: [
    { widgetId: ID(2), revision: HEX64, bounds: { x: 0, y: 0, width: 400, height: 300 } },
  ],
  canvasRemove: [{ widgetId: ID(2), revision: HEX64 }],
  inboxAdd: [{}],
  inboxArchive: [{ item: "Incoming/a.md" }],
  inboxMove: [{ item: "Incoming/a.md", targetFolder: "people" }],
  liveResume: [{ path: "a.md" }],
  memberAppShare: [{ personalApp: "apps/hello" }],
  memberAppFork: [{ publicationId: HEX64, personalApp: "apps/hello" }],
  memberAppPromote: [{ publicationId: HEX64, folder: "apps/hello" }],
  memberAppWithdraw: [{ publicationId: HEX64 }],
  memberAppSharing: [{ membersCanShare: true }],
  restoreProtectedCopy: [{ id: ID(2) }],
  chatRetry: [{ thread: "thread-1" }],
  endedCopyPreview: [{ copyId: "ws-ended" }],
  endedCopyTrash: [{ copyId: "ws-ended", previewToken: "token-1" }],
  endedCopyKeep: [{ copyId: "ws-ended", previewToken: "token-1" }],
  updateCheck: [{}],
  updateDownload: [{}],
  updateRestart: [{}],

  // Shares, automations host, webhooks, members, account.
  shareCopy: [{ shareId: "share-1", grantId: "grant-1" }],
  shareAgents: [{ shareId: "share-1", grantId: "grant-1" }],
  shareDisconnect: [{ shareId: "share-1", grantId: "grant-1", connectionId: "conn-1" }],
  shareCanvas: [
    { canvas: "Shop", to: "sam@example.com", level: "view" },
    {
      canvas: "Shop",
      to: "sam@example.com",
      level: "edit",
      lists: [{ datasetId: "stock" }],
      collections: ["Work/Leads"],
    },
  ],
  shareLevel: [{ shareId: "share-1", grantId: "grant-1", level: "comment" }],
  shareEnd: [{ shareId: "share-1", grantId: "grant-1" }],
  automationHost: [{}],
  webhookList: [{}],
  secretList: [{}],
  members: [
    { request: { action: "list" } },
    { request: { action: "level", level: "view" } },
    { request: { action: "folder", change: { folder: "people", members: "view", people: [] } } },
    { request: { action: "remove", person: "sam@example.com" } },
    { request: { action: "group", group: "Shop" } },
    { request: { action: "invite", email: "sam@example.com" } },
    { request: { action: "link", change: "reset" } },
    { request: { action: "role", person: "sam@example.com", role: "admin" } },
    { request: { action: "deleteMessage", threadId: "thread-1", messageId: "msg-1" } },
  ],
  accountDeletePreview: [{}],
  accountDelete: [{ server: "https://example.test", previewToken: "preview-1", password: "pw" }],

  // Access.
  accessRefresh: [{}],
  accessObject: [
    { ref: { kind: "path", path: "a.md", versionId: null } },
    { ref: { kind: "file", objectId: "obj-1" } },
  ],
  accessSharing: [{ lane: "granted" }],

  // Collections, apps.
  automationButtons: [{ collectionPath: "people" }],
  dataset: [
    { request: { action: "list", workspaceId: WORKSPACE } },
    { request: { action: "describe", workspaceId: WORKSPACE, datasetId: ID(1) } },
    {
      request: {
        action: "invoke",
        workspaceId: WORKSPACE,
        datasetId: ID(1),
        operationId: ID(4),
        revision: 1,
        revisionSha256: "a".repeat(64),
        input: {},
        idempotencyKey: "read",
      },
    },
    {
      request: {
        action: "invokeMany",
        workspaceId: WORKSPACE,
        datasetPath: "equipment/dataset.json",
        operationId: ID(4),
        revision: 1,
        revisionSha256: HEX64,
        rows: [{ input: {}, idempotencyKey: "row-1" }],
      },
    },
    {
      request: {
        action: "describe",
        workspaceId: WORKSPACE,
        datasetPath: "equipment/dataset.json",
      },
    },
    {
      request: {
        action: "prepare",
        workspaceId: WORKSPACE,
        descriptorPath: "equipment/dataset.json",
      },
    },
    // The definition's output type is what parsing leaves, which the literal cannot spell.
    {
      request: { action: "create", workspaceId: WORKSPACE, definition: datasetDefinition as never },
    },
    {
      request: { action: "export", workspaceId: WORKSPACE, datasetPath: "equipment/dataset.json" },
    },
    {
      request: {
        action: "export",
        workspaceId: WORKSPACE,
        datasetPath: "equipment/dataset.json",
        savePath: ABS,
      },
    },
    {
      request: {
        action: "confirmApproval",
        workspaceId: WORKSPACE,
        datasetPath: "equipment/dataset.json",
        revisionSha256: HEX64,
      },
    },
    { request: { action: "prepareRecovery", workspaceId: WORKSPACE } },
    { request: { action: "prepareRecovery", workspaceId: WORKSPACE, sourcePath: ABS } },
    {
      request: {
        action: "removeGrant",
        workspaceId: WORKSPACE,
        datasetPath: "equipment/dataset.json",
        principalKey: "person:sam",
      },
    },
    {
      request: {
        action: "claimRecovery",
        workspaceId: WORKSPACE,
        transferId: ID(8),
        manifestSha256: HEX64,
        sourceCursor: {
          workspaceId: WORKSPACE,
          datasetId: ID(9),
          hostEpoch: "epoch-1",
          approvedRevisionHash: HEX64,
          revision: 1,
          digest: HEX64,
        },
        oldHostStopped: true,
      },
    },
  ],
  appPublication: [
    { request: { action: "stage", workspaceId: WORKSPACE, appRoot: "apps/hello" } },
    { request: { action: "listStaged", workspaceId: WORKSPACE } },
    { request: { action: "discardStaged", workspaceId: WORKSPACE, stageId: ID(10) } },
    { request: { action: "list", workspaceId: WORKSPACE, appRoot: "apps/hello" } },
    { request: { action: "cancel", workspaceId: WORKSPACE, approvalId: ID(5) } },
    {
      request: {
        action: "createLink",
        workspaceId: WORKSPACE,
        appRoot: "apps/hello",
        paths: ["people", "notes/b.md"],
        access: "view",
        operationId: ID(6),
      },
    },
    { request: { action: "personalFolder", workspaceId: WORKSPACE } },
    {
      request: { action: "offer", workspaceId: WORKSPACE, appRoot: "hello", operationId: ID(6) },
    },
    { request: { action: "prepareLocal", workspaceId: WORKSPACE, appRoot: "apps/hello" } },
    {
      request: {
        action: "withdraw",
        workspaceId: WORKSPACE,
        publicationId: HEX64,
        expectedAuthorityRevision: 1,
      },
    },
    {
      request: {
        action: "removeUser",
        workspaceId: WORKSPACE,
        shareId: "share-1",
        appUserId: ID(7),
      },
    },
    // A deploy that confirms a review, and the review's approval.
    {
      request: {
        action: "deploy",
        workspaceId: WORKSPACE,
        appRoot: "apps/hello",
        operationId: ID(10),
        approvalId: ID(11),
        candidateDigest: HEX64,
      },
    },
    {
      request: {
        action: "approve",
        workspaceId: WORKSPACE,
        approvalId: ID(11),
        candidateDigest: HEX64,
      },
    },
  ],
  ownerAppResponses: [
    { request: { action: "list", workspaceId: WORKSPACE, grantId: "grant-1", limit: 100 } },
    {
      request: {
        action: "undo",
        workspaceId: WORKSPACE,
        grantId: "grant-1",
        limit: 100,
        operationId: "op-1",
      },
    },
  ],

  // Chat.
  groups: [{}],
  canvasList: [{}],
  canvasRead: [{}],
  canvasPlace: [{ reference: "A".repeat(43) }],
  browser: [
    { request: { action: "status" } },
    { request: { action: "open", url: "https://example.com/" } },
  ],
  link: [
    { target: { kind: "path", path: "a.md" } },
    { target: { kind: "group", group: "general" } },
    { target: { kind: "thread", thread: "thread-1" } },
  ],
  groupCreate: [{ name: "general" }],
  threads: [{ group: "general" }],
  // The smallest timeoutMs the schema allows.
  watch: [{ timeoutMs: 0 }],
  inbox: [{}],
  notices: [{}],
  show: [
    { target: "general", peek: true },
    { target: "general", peek: false },
  ],
  post: [{ group: "general", attachments: [], needsDecision: false, body: "hi" }],
  reply: [{ thread: "thread-1", attachments: [], needsDecision: false, body: "hi" }],
  nothingToReport: [{ thread: "thread-1" }],
  react: [{ message: "msg-1", emoji: "+1" }],
  chatDelete: [{ message: "msg-1" }],
  grep: [
    {
      pattern: "tokyo",
      ignoreCase: false,
      filesWithMatches: false,
      context: 0,
      limit: 10,
      regex: false,
    },
  ],
  export: [
    { scope: { kind: "all" }, outDir: ABS },
    { scope: { kind: "group", group: "general" }, outDir: ABS },
  ],
  moments: [{}, { path: "a.md" }],
  moment: [{ id: "moment-1" }],
  fileChats: [{ path: "a.md" }],
  chat: [{ threadId: "thread-1" }, { group: "general" }],
  groupsFull: [{}],
  fileChatStart: [{ path: "a.md", title: "Question", body: "hi" }],

  // Collection records.
  collectionQuery: [
    { collectionPath: "people" },
    {
      collectionPath: "people",
      cursor: { sortValues: [], recordPath: "people/ada.md", recordId: RECORD },
    },
  ],
  collectionRecord: [{ collectionPath: "people", recordId: RECORD, historyLimit: 1 }],
  collectionSetFields: [{ recordPath: "people/ada.md", fields: { name: "Ada" } }],
  collectionCreateRecord: [{ collectionPath: "people", name: "ada", fields: {} }],

  // Files and documents.
  fileWrite: [
    { files: [{ path: "a.md", contentBase64: "aGk=" }], requestId: REQUEST_ID },
    {
      files: [{ path: "notes.txt", contentBase64: "aGk=", expectedSha256: "a".repeat(64) }],
      requestId: REQUEST_ID,
    },
  ],
  fileDuplicate: [{ path: "a.md", requestId: REQUEST_ID }],
  fileMove: [{ fromPath: "a.md", toPath: "notes/b.md", requestId: REQUEST_ID }],
  fileDelete: [{ path: "a.md", requestId: REQUEST_ID }],
  fileList: [{ shareId: "share-1" }],
  documentRead: [{ path: "a.md" }],
  documentHeld: [{ path: "a.md" }],
  documentEdit: [{ path: "a.md", replacement: "x" }],
  documentCreate: [{ path: "a.md", markdown: "# a" }],
  historyOperation: [{ operationId: OPERATION }],
  historyUndo: [{ operationId: OPERATION }],

  // Versions.
  versionList: [{}],
  versionCompare: [{ version: "v1" }, { version: "v1", afterPath: "a.md" }],
  versionConflicts: [{}],
  versionCreate: [{ name: "v1" }],
  versionSwitch: [{ version: "v1" }],
  versionMerge: [{ version: "v1" }],
  versionUpdate: [{ version: "v1" }],
  versionArchive: [{ version: "v1", restore: false }],
  versionResolve: [{ conflictId: "conflict-1", resolution: { keep: "current" } }],

  // Kept copies, live documents, held changes.
  keptCopies: [{}],
  workspaceStatus: [{}],
  saveKeptCopy: [{ id: 1 }],
  discardProtectedCopy: [{ id: ID(2) }],
  retainedCopies: [{}],
  deleteRetainedCopies: [{ copies: [{ id: 1, revision: 1 }], acceptLateWriteRisk: true }],
  liveKeptEdits: [{}],
  saveRecoveryCopy: [{ path: "a.md" }],
  retryKeptEdits: [{ path: "a.md", incident: "incident-1" }],
  stopAgain: [{ path: "a.md", incident: "incident-1" }],
  keepOutsideChange: [{ path: "a.md" }],
  heldNoteChange: [
    { path: "a.md", action: "review" },
    { path: "a.md", action: "drop", token: HEX64 },
  ],
  liveDocuments: [{}],
  liveStop: [{ path: "a.md" }],

  // Automations.
  automationRuns: [{ collectionPath: "people", automation: "auto-1" }],
  automationList: [{ collectionPath: "people" }],
  automationSwitch: [
    {
      collectionPath: "people",
      automation: "auto-1",
      enabled: true,
      expectedContentHash: HEX64,
      reformat: false,
      submitId: "submit-1",
    },
  ],
  automationRun: [{ collectionPath: "people", automation: "auto-1", run: "run-1" }],
  automationRetry: [
    { collectionPath: "people", automation: "auto-1", run: "run-1", startOver: false },
  ],
  automationPress: [{ collectionPath: "people", field: "Send", record: RECORD, confirm: [] }],
};
