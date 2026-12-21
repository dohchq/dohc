import { createHash } from "node:crypto";
import { homedir } from "node:os";
import {
  AppBackendRuntimeError,
  evaluateAppOperation,
  initializeAppDatabase,
  isAppBackendRuntimeError,
  type AppBackendRuntimeOptions,
  type JsonValue,
} from "@dohc/app-backend-runtime";
import { missingUndo } from "@dohc/app-backend-runtime/dataset-host";
import { orderedRequestIds } from "@dohc/app-backend-runtime/supervisor";
import {
  OwnerAppPublicationRequest,
  OwnerAppPublicationResult,
  type AppFrontendDiagnostic,
  type AppFrontendSeedStep,
  type AppReadiness,
} from "@dohc/cli/app-publication";
import {
  parseAppBackendInvokeRequest,
  parseAppBackendJson,
} from "@dohc/security-contract/app-backend";
import {
  APP_COLLECTION_MAX_SCHEMA_BYTES,
  compareAppCollectionPaths,
  isAppCollectionPageRequest,
  pageAppCollectionRecords,
  projectAppCollectionRecord,
  validateAppCollectionCreateFields,
  validateAppCollectionSchema,
} from "@dohc/security-contract/app-collection-checks";
import {
  parseAppCollectionCreateRequest,
  type AppCollectionReceipt,
  type AppDatasetCapability,
  type AppPublicationCandidate,
} from "@dohc/security-contract/app-publication";
import type { DatasetRevision } from "@dohc/security-contract/dataset";
import { isShareablePath } from "@dohc/security-contract/share-selector";
import { isSharedWithMePath } from "@dohc/workspace-core";
import type { VersionedLiveAdapter } from "@dohc/workspace-engine-client";
import type {
  BackendFailureHint,
  runAppFrontendBrowserVerification,
} from "../window/appFrontendVerifyBrowser";
import type { ClosedAppBuild, ClosedAppBuildRequest } from "./closedAppCompiler";
import { datasetExamples, documentExamples, exampleDataSkipped } from "./dryRunExampleData";
import {
  createLocalAppLaunchHost,
  LocalAppUnavailableError,
  type LocalAppAction,
  type LocalAppLaunchBackend,
} from "./localAppLaunch";
import type { LocalAppKind } from "./localAppStore";
import { DatasetAddressUnavailableError } from "./datasetAddress";
import { selectDatasetCapability } from "./localDatasetApps";
import { PREVIEW_READ_ONLY } from "./localPreviewStore";
import {
  CollectionRulesNotSharedError,
  prepareLocalAppPublication,
  type AppPublicationPreparationDependencies,
} from "./ownerAppPublication";

type VerifyFrontendRequest = Extract<OwnerAppPublicationRequest, { action: "verifyFrontend" }> & {
  versionId: string;
};
type VerifyFrontendResult = Extract<OwnerAppPublicationResult, { kind: "frontendVerified" }>;

export interface VerifyLocalAppFrontendDeps {
  workspaceId: string;
  /** Folders whose paths diagnostics hide, as `<workspace>`. */
  workspaceRoot: string | readonly string[];
  signal: AbortSignal;
  assertCurrent(): void;
  flushCapture(): Promise<{ deferredWrites: readonly string[] }>;
  withAdapter<T>(work: (adapter: VersionedLiveAdapter) => Promise<T>): Promise<T | null>;
  compile(request: ClosedAppBuildRequest, signal: AbortSignal): Promise<ClosedAppBuild>;
  compileDataset(source: string, path: string, signal: AbortSignal): Promise<string>;
  datasetRuntime: AppBackendRuntimeOptions;
  approvedArtifacts(datasetId: string): Promise<{
    revision: DatasetRevision;
    schemaSql: string;
    operationSource: string;
    active: boolean;
  }>;
  verificationPublication(publicationId: string): Promise<{
    publicationId: string;
    authorityRevision: number;
    appRoot: string;
    kind: LocalAppKind;
    resourceId: string;
    candidate: AppPublicationCandidate;
    files: ClosedAppBuild["files"];
  }>;
  hasLocalPublication(publicationId: string): Promise<boolean>;
  workspacePublication(
    publicationId: string,
    memberId: string | undefined,
  ): Promise<{
    readiness: AppReadiness;
    served?: {
      authorityRevision: number;
      candidate: AppPublicationCandidate;
      files: ClosedAppBuild["files"];
    };
  }>;
  runBrowser: typeof runAppFrontendBrowserVerification;
  /** A Personal app's files, read from outside the workspace. Collection files still come from the workspace. */
  appSource?(adapter: VersionedLiveAdapter): AppPublicationPreparationDependencies["adapter"];
  resolveDatasetCapability?: AppPublicationPreparationDependencies["resolveDatasetCapability"];
  /** Runs Collection actions as a member with this access, in place of the owner. */
  datasetCaller?(datasetId: string): { access: "view" | "comment" | "edit"; helper: boolean };
  /** A received share's files. Its app runs against the Collection rules in the share, never the owner's. */
  sharedPath?(path: string): boolean;
  sharedDatasetId?: AppPublicationPreparationDependencies["sharedDatasetId"];
  /** Whether a received share lets its recipient add records in this document Collection folder. */
  sharedCreates?(collectionPath: string): boolean;
}

/** The Collection's rule files can't be read here, or don't match its approved revision. */
export class CollectionRulesUnavailableError extends Error {}

const sha256 = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const base32 = (bytes: Uint8Array) =>
  [...bytes].map((byte) => "abcdefghijklmnopqrstuvwxyz234567"[byte % 32]).join("");
const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const actionToBrokerOp = (action: LocalAppAction | "file") =>
  action === "list"
    ? "collection.list"
    : action === "create"
      ? "collection.create"
      : action === "query"
        ? "backend.invoke"
        : `backend.${action}`;

export function createDiagnosticScrubber(
  workspaceRoot: string | readonly string[],
  origin?: string,
) {
  const workspaceRoots = [workspaceRoot].flat();
  const roots = [...workspaceRoots, homedir()].filter(Boolean).flatMap((root) => {
    const replacement = workspaceRoots.includes(root) ? "<workspace>" : "<home>";
    return [
      root.replace(/\\/g, "/").replace(/\/+$/, ""),
      root.replace(/\//g, "\\").replace(/\\+$/, ""),
    ].map((variant) => ({ re: new RegExp(escapeRegex(variant), "gi"), replacement }));
  });
  const originRe = origin ? new RegExp(escapeRegex(origin), "gi") : null;
  return (raw: string): string => {
    let text = raw
      .replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")
      .replace(/[\u0000-\u001f\u007f]+/g, " ")
      .replace(/https?:\/\/127\.0\.0\.1:\d+[^\s"'<>]*/gi, "<local-app>")
      .replace(/Bearer\s+\S+/gi, "Bearer <redacted>")
      .replace(
        /["']?(?:shareToken|token|handoff|x-dohc-app-proof)["']?\s*[=:]\s*(?:"[^"]*"|'[^']*'|\S+)/gi,
        "<redacted>",
      );
    if (originRe) text = text.replace(originRe, "<local-app>");
    for (const { re, replacement } of roots) text = text.replace(re, replacement);
    text = text
      .replace(/[A-Za-z]:[\\/][^\s"'<>]+/g, "<path>")
      .replace(/(^|[\s(])\/(?:Users|home|var|tmp|private|etc|opt|mnt)\/[^\s"'<>]+/g, "$1<path>")
      .replace(/\s+/g, " ")
      .trim();
    return text.length > 200 ? `${text.slice(0, 199)}…` : text;
  };
}

function classifyCompileDiagnostic(
  error: unknown,
  appRoot: string,
  scrub: (value: string) => string,
): AppFrontendDiagnostic {
  const raw = error instanceof Error ? error.message : String(error);
  const loc =
    /(?:^|\n)([^:\s][^:\n]*):(\d+):(\d+):\s*ERROR:/.exec(raw) ??
    /^([^:\s][^:]*):(\d+):\s*(.+)$/.exec(raw);
  const locFields: Partial<AppFrontendDiagnostic> = {};
  if (loc && !loc[1]!.includes("\\") && isShareablePath(loc[1]!) && !isSharedWithMePath(loc[1]!)) {
    locFields.path = loc[1]!;
    if (Number.isSafeInteger(Number(loc[2])) && Number(loc[2]) > 0) locFields.line = Number(loc[2]);
    if (Number.isSafeInteger(Number(loc[3])) && Number(loc[3]) > 0)
      locFields.column = Number(loc[3]);
  }
  const detail = scrub(raw);
  const detailField = detail ? { detail } : {};
  if (locFields.path && locFields.line) {
    return {
      code: "compile_error",
      severity: "error",
      ...locFields,
      ...detailField,
      remedy: "Fix the frontend syntax or bundle error reported above and verify again.",
    };
  }
  const manifestPath = `${appRoot}/app.publish.json`;
  const rules: Array<
    [RegExp, AppFrontendDiagnostic["code"], string, Partial<AppFrontendDiagnostic>]
  > = [
    [
      /needs a newer version of dohc/,
      "manifest_error",
      "Update dohc, then verify again. Keep the version in app.publish.json.",
      isShareablePath(manifestPath) ? { path: manifestPath } : {},
    ],
    [
      /does not exist|not among its inputs|cannot include live documents/i,
      "missing_input",
      "List every imported file relative to the app root in app.publish.json inputs.",
      locFields,
    ],
    [
      /app\.publish\.json/i,
      "manifest_error",
      "Fix app.publish.json (version, entryPath, inputs, packageMap, and binding fields).",
      isShareablePath(manifestPath) ? { path: manifestPath } : {},
    ],
    [
      /collection\.yaml|collection schema|Collection fields/i,
      "collection_schema_error",
      "Check the Collection schema and declared allowedFields/readFields in app.publish.json.",
      locFields,
    ],
    [
      /Collection|dataset|operationId/i,
      "dataset_binding_error",
      "Verify datasetPath, revision/revisionSha256, and operationIds match the approved Collection.",
      locFields,
    ],
  ];
  const matched = rules.find(([pattern]) => pattern.test(raw));
  return matched
    ? { code: matched[1], severity: "error", ...matched[3], ...detailField, remedy: matched[2] }
    : {
        code: "compile_error",
        severity: "error",
        ...locFields,
        ...detailField,
        remedy: "Fix the frontend syntax or bundle error reported above and verify again.",
      };
}

const MAX_DIAGNOSTICS = 64;

function outsideAppRootDiagnostics(candidate: AppPublicationCandidate): AppFrontendDiagnostic[] {
  const prefix = `${candidate.appRoot}/`;
  const outsidePaths = [
    ...new Set(
      [candidate.entryPath, ...candidate.inputs.map((file) => file.path)].filter(
        (path) => path !== candidate.appRoot && !path.startsWith(prefix),
      ),
    ),
  ];
  return outsidePaths.map((path) => ({
    code: "input_outside_app_root" as const,
    severity: "warning" as const,
    path,
    detail:
      "Path is outside the app folder; a default share link scoped to the app folder will refuse it.",
    remedy:
      "Move shared files inside the app folder, or create a share link whose paths include every referenced folder.",
  }));
}

function readinessDiagnostic(
  readiness: AppReadiness,
  memberId: string | undefined,
  member: AppReadiness["members"][number] | undefined,
): AppFrontendDiagnostic | null {
  const notReady = readiness.collections.find((entry) => entry.state !== "ready");
  if (readiness.state !== "active" || notReady)
    return {
      code: "publication_not_ready",
      severity: "error",
      detail: notReady
        ? `Collection "${notReady.name}" is ${notReady.state}.`
        : `This app is ${readiness.state}.`,
      remedy:
        "No member can open this app now. Run app readiness, then publish or approve the app again.",
    };
  if (memberId === undefined || member?.opens) return null;
  return {
    code: "member_cannot_open",
    severity: "error",
    detail: member
      ? `Reason: ${member.reason ?? "unknown"}.`
      : "No current member has this memberId.",
    remedy:
      "Give the member access to the app folder and every Collection it uses, or pick a memberId from members list.",
  };
}

const failedBeforeLaunch = (
  target: VerifyFrontendResult["target"],
  diagnostic: AppFrontendDiagnostic,
  stage: "compile" | "runtime" = "compile",
) =>
  OwnerAppPublicationResult.parse({
    kind: "frontendVerified",
    ok: false,
    stage,
    target,
    startupOk: false,
    stepsOk: false,
    handshake: { delivered: false, messageCount: 0 },
    brokerCalls: [],
    steps: [],
    diagnostics: [diagnostic],
    externalRequestsBlocked: 0,
  }) as VerifyFrontendResult;

const rulesUnavailable = (error: Error, scrub: (raw: string) => string): AppFrontendDiagnostic => ({
  code: "collection_rules_unavailable",
  severity: "error",
  ...(scrub(error.message) ? { detail: scrub(error.message) } : {}),
  remedy:
    "Make sure the Collection's folder is visible to you and finished syncing, then verify again. Ask the owner if its rules changed.",
});

export type DryRunDataset = Awaited<ReturnType<VerifyLocalAppFrontendDeps["approvedArtifacts"]>>;

type DryRunDataDeps = Pick<
  VerifyLocalAppFrontendDeps,
  "workspaceId" | "signal" | "assertCurrent" | "withAdapter"
>;

/** The approved Collections and the Collection schema an app's candidate binds to. */
export async function resolveDryRunData(
  candidate: AppPublicationCandidate,
  deps: DryRunDataDeps & Pick<VerifyLocalAppFrontendDeps, "approvedArtifacts">,
): Promise<{ resolvedDatasets: Map<string, DryRunDataset>; collectionSchemaText?: string }> {
  const resolvedDatasets = new Map<string, DryRunDataset>();
  for (const cap of candidate.capabilities) {
    if (cap.kind !== "dataset" || resolvedDatasets.has(cap.datasetId)) continue;
    const approved = await deps.approvedArtifacts(cap.datasetId);
    deps.signal.throwIfAborted();
    deps.assertCurrent();
    if (!approved.active) throw new Error("This Collection is unavailable on this device.");
    resolvedDatasets.set(cap.datasetId, approved);
  }
  return { resolvedDatasets, collectionSchemaText: await readDryRunSchema(candidate, deps) };
}

/** The schema of the document Collection a candidate creates, as the candidate was built with it. */
export async function readDryRunSchema(
  candidate: AppPublicationCandidate,
  deps: DryRunDataDeps,
): Promise<string | undefined> {
  const cap = candidate.capabilities.find((entry) => entry.kind === "collection-create");
  if (!cap) return undefined;
  const schemaBytes = await deps.withAdapter(async (adapter) => {
    const meta = await adapter.captureSourceMetadata({
      workspaceId: deps.workspaceId,
      versionId: candidate.versionId,
      paths: [`${cap.collectionPath}/collection.yaml`],
      bounds: { maxInputFiles: 1, maxInputBytes: APP_COLLECTION_MAX_SCHEMA_BYTES },
      signal: deps.signal,
    });
    return (await adapter.hydrateCapturedSources(meta, deps.signal))[0]?.bytes ?? null;
  });
  deps.signal.throwIfAborted();
  deps.assertCurrent();
  if (!schemaBytes || sha256(schemaBytes) !== cap.schemaSha256)
    throw new Error("The Collection schema changed. Prepare the app again.");
  return new TextDecoder("utf-8", { fatal: true }).decode(schemaBytes);
}

class DatasetCompileError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}
class DryRunSeedError extends Error {}

const rulesNotShared: AppFrontendDiagnostic = {
  code: "collection_rules_not_shared",
  severity: "error",
  detail:
    "Frontend compiled, but Collection rules files are not in this share, so Collection calls were not verified.",
  remedy:
    "Ask the workspace owner to share the Collection rules files (dataset.json, schema.sql, operations.js, or collection.yaml) to verify Collection behavior.",
};

export async function verifyLocalAppFrontend(
  input: VerifyFrontendRequest,
  deps: VerifyLocalAppFrontendDeps,
): Promise<VerifyFrontendResult> {
  const current = () => {
    deps.signal.throwIfAborted();
    deps.assertCurrent();
  };
  current();
  const scrub = createDiagnosticScrubber(deps.workspaceRoot);

  let target: VerifyFrontendResult["target"];
  let candidate: AppPublicationCandidate;
  let files: ClosedAppBuild["files"];
  let publicationId: string;
  let authorityRevision: number;
  let resolvedDatasets = new Map<string, DryRunDataset>();
  let collectionSchemaText: string | undefined;
  let member: AppReadiness["members"][number] | undefined;

  const workspace =
    input.publicationId === undefined ||
    (input.memberId === undefined && (await deps.hasLocalPublication(input.publicationId)))
      ? null
      : await deps.workspacePublication(input.publicationId, input.memberId);
  current();
  if (workspace) {
    const { readiness, served } = workspace;
    member = readiness.members.find((entry) => entry.memberId === input.memberId);
    target = {
      kind: "publication",
      publicationId: readiness.publicationId,
      appRoot: readiness.appRoot,
      authorityRevision: readiness.authorityRevision,
      audience: "workspace",
      ...(input.memberId === undefined ? {} : { memberId: input.memberId }),
    };
    const blocked = readinessDiagnostic(readiness, input.memberId, member);
    if (blocked || !served)
      return failedBeforeLaunch(
        target,
        blocked ?? {
          code: "publication_not_ready",
          severity: "error",
          remedy: "Run app readiness to see why members cannot open this app.",
        },
      );
    ({ authorityRevision, candidate, files } = served);
    publicationId = readiness.publicationId;
    for (const cap of candidate.capabilities) {
      if (cap.kind !== "dataset" || resolvedDatasets.has(cap.datasetId)) continue;
      const approved = await deps.approvedArtifacts(cap.datasetId);
      current();
      if (!approved.active) throw new Error("This Collection is unavailable on this device.");
      resolvedDatasets.set(cap.datasetId, approved);
    }
  } else if (input.publicationId !== undefined) {
    const pub = await deps.verificationPublication(input.publicationId);
    current();
    ({ publicationId, authorityRevision, candidate, files } = pub);
    target = { kind: "publication", publicationId, appRoot: pub.appRoot, authorityRevision };
    ({ resolvedDatasets, collectionSchemaText } = await resolveDryRunData(candidate, deps));
  } else {
    const appRoot = input.appRoot!;
    if (!isShareablePath(appRoot) || isSharedWithMePath(appRoot))
      throw new Error("Choose an app in your workspace.");
    const capture = await deps.flushCapture();
    current();
    let prepared: Awaited<ReturnType<typeof prepareLocalAppPublication>> | null;
    try {
      prepared = await deps.withAdapter((adapter) =>
        prepareLocalAppPublication(
          { workspaceId: deps.workspaceId, appRoot, versionId: input.versionId },
          {
            adapter: deps.appSource ? deps.appSource(adapter) : adapter,
            datasetAdapter: adapter,
            signal: deps.signal,
            assertCurrent: current,
            compile: deps.compile,
            deferredWrites: capture.deferredWrites,
            onCollectionSchema: (text) => {
              collectionSchemaText = text;
            },
            resolveDatasetRevision: async (binding) => {
              const approved = await deps.approvedArtifacts(binding.datasetId);
              current();
              if (!approved.active)
                throw new Error("This Collection is unavailable on this device.");
              resolvedDatasets.set(binding.datasetId, approved);
              return approved.revision;
            },
            resolveDatasetCapability: deps.resolveDatasetCapability,
            sharedPath: deps.sharedPath,
            sharedDatasetId: deps.sharedDatasetId,
          },
        ),
      );
    } catch (error) {
      current();
      return failedBeforeLaunch(
        { kind: "candidate", appRoot },
        error instanceof CollectionRulesNotSharedError
          ? rulesNotShared
          : error instanceof CollectionRulesUnavailableError ||
              // A Personal app's dataset.json may be hidden from the member, or not synced yet.
              (deps.resolveDatasetCapability && error instanceof DatasetAddressUnavailableError)
            ? rulesUnavailable(error, scrub)
            : classifyCompileDiagnostic(error, appRoot, scrub),
      );
    }
    current();
    if (!prepared) throw new Error("dohc could not capture this app. Restart dohc and try again.");
    ({ candidate, files } = prepared);
    publicationId = sha256(`dohc-verify:${candidate.buildDigest}`);
    authorityRevision = 1;
    target = {
      kind: "candidate",
      appRoot: candidate.appRoot,
      sourceRevision: candidate.sourceRevision,
    };
    if (deps.resolveDatasetCapability) {
      for (const cap of candidate.capabilities) {
        if (cap.kind !== "dataset" || resolvedDatasets.has(cap.datasetId)) continue;
        let resolved: DryRunDataset;
        try {
          resolved = await deps.approvedArtifacts(cap.datasetId);
        } catch (error) {
          current();
          if (error instanceof CollectionRulesUnavailableError)
            return failedBeforeLaunch(target, rulesUnavailable(error, scrub));
          throw error;
        }
        current();
        if (!resolved.active) throw new Error("This Collection is unavailable on this device.");
        resolvedDatasets.set(cap.datasetId, resolved);
      }
    }
  }

  let dryRun: Awaited<ReturnType<typeof createDryRunAppHost>>;
  try {
    dryRun = await createDryRunAppHost({
      ...deps,
      candidate,
      files,
      publicationId,
      authorityRevision,
      resolvedDatasets,
      collectionSchemaText,
      member,
      collectHints: true,
      ...(input.seed ? { seed: input.seed } : {}),
      exampleData: input.exampleData === true,
      timeoutMs: input.timeoutMs ?? 10_000,
    });
  } catch (error) {
    if (!(error instanceof DatasetCompileError) && !(error instanceof DryRunSeedError)) throw error;
    current();
    const detail = scrub(error.message);
    const seed = error instanceof DryRunSeedError;
    return failedBeforeLaunch(
      target,
      {
        code: seed ? "seed_error" : "dataset_binding_error",
        severity: "error",
        ...(detail ? { detail } : {}),
        remedy: seed
          ? "Fix the seed step named above, or the Collection action it runs, and verify again."
          : "Fix the Collection operations source or approval before verifying this app.",
      },
      seed ? "runtime" : "compile",
    );
  }
  try {
    const report = await deps.runBrowser({
      startSession: () =>
        dryRun.host.launchSession(dryRun.publicationId, deps.signal, { observeBroker: true }),
      expectStartupBackend: input.expectStartupBackend,
      steps: input.steps,
      timeoutMs: input.timeoutMs ?? 10_000,
      signal: deps.signal,
      consumeBackendHint: dryRun.consumeBackendHint,
      scrub,
    });
    current();
    const outsideWarnings = outsideAppRootDiagnostics(candidate);
    if (
      deps.sharedPath &&
      candidate.capabilities.some(
        (cap) => cap.kind === "dataset" || cap.kind === "collection-create",
      )
    )
      outsideWarnings.push({
        code: "collection_rules_as_shared",
        severity: "warning",
        detail:
          "Collection calls ran against the rules files in this share, not rules the owner approved.",
        remedy:
          "Ask the workspace owner to verify the app if its Collection rules may have changed.",
      });
    const diagnostics = [
      ...report.diagnostics,
      ...dryRun.seedDiagnostics.map(({ detail, ...entry }) => {
        const clean = scrub(detail ?? "");
        return clean ? { ...entry, detail: clean } : entry;
      }),
      ...outsideWarnings,
    ].slice(0, MAX_DIAGNOSTICS);
    return OwnerAppPublicationResult.parse({
      kind: "frontendVerified",
      target,
      ...report,
      diagnostics,
    }) as VerifyFrontendResult;
  } finally {
    await dryRun.close();
  }
}

/** The empty backend headless verification and the owner's Preview both run: nothing reaches a live Collection. */
export async function createDryRunAppHost(
  input: Pick<
    VerifyLocalAppFrontendDeps,
    | "datasetRuntime"
    | "compileDataset"
    | "signal"
    | "assertCurrent"
    | "datasetCaller"
    | "sharedCreates"
  > & {
    candidate: AppPublicationCandidate;
    files: ClosedAppBuild["files"];
    publicationId?: string;
    authorityRevision?: number;
    checkBrowserPublication?: LocalAppLaunchBackend["checkBrowserPublication"];
    resolvedDatasets: ReadonlyMap<string, DryRunDataset>;
    collectionSchemaText?: string;
    member?: AppReadiness["members"][number];
    /** Keep why backend calls failed, for a verification that reads them back. */
    collectHints?: boolean;
    /** Rows to add to the temporary data before the app starts. */
    seed?: readonly AppFrontendSeedStep[];
    exampleData?: boolean;
    timeoutMs?: number;
  },
) {
  const { candidate, files, resolvedDatasets, collectionSchemaText, member } = input;
  const publicationId = input.publicationId ?? sha256(`dohc-verify:${candidate.buildDigest}`);
  const authorityRevision = input.authorityRevision ?? 1;
  const current = () => {
    input.signal.throwIfAborted();
    input.assertCurrent();
  };
  const hints = new Map<string, BackendFailureHint[]>();
  const recordHint = (op: string, operation: string | undefined, hint: BackendFailureHint) => {
    if (!input.collectHints) return;
    const key = `${op}:${operation ?? ""}`;
    hints.set(key, [...(hints.get(key) ?? []), hint]);
  };
  function failBackend(
    op: string,
    operation: string | undefined,
    reasonCode:
      | "unconnected"
      | "unsupported_in_dry_run"
      | "operation_not_approved"
      | "runtime_error",
    detail: string,
    remedy: string,
    message: string,
  ): never {
    recordHint(op, operation, {
      reasonCode,
      diagnosticCode: `broker_${reasonCode}`,
      detail,
      remedy,
    });
    throw new Error(message);
  }
  const consumeBackendHint = (op: string, operation?: string): BackendFailureHint | undefined => {
    const key = `${op}:${operation ?? ""}`;
    const list = hints.get(key);
    const first = list?.shift();
    if (list?.length === 0) hints.delete(key);
    return first;
  };

  const datasetCapabilities = candidate.capabilities.filter(
    (cap): cap is AppDatasetCapability => cap.kind === "dataset",
  );
  const collectionCapability = candidate.capabilities.find(
    (cap) => cap.kind === "collection-create",
  );
  type DryDatasetState = {
    resolved: DryRunDataset;
    compiledSource: string;
    currentDb: Uint8Array;
    dbRevision: number;
    chain: Promise<void>;
    receipts: Map<
      string,
      {
        payloadSha256: string;
        response: { result: JsonValue; revision: number; replayed: boolean };
      }
    >;
  };
  const dryDatasets = new Map<string, DryDatasetState>();
  const nextRequestId = orderedRequestIds();

  for (const cap of datasetCapabilities) {
    if (dryDatasets.has(cap.datasetId)) continue;
    const resolved = resolvedDatasets.get(cap.datasetId);
    if (!resolved) throw new Error("This Collection is unavailable on this device.");
    // A candidate under review runs only on the Collection version it was built for. A published
    // app runs on the approved version, which can be a compatible later one, as it does live.
    if (
      input.publicationId === undefined &&
      (resolved.revision.revision !== cap.revision ||
        resolved.revision.revisionSha256 !== cap.revisionSha256)
    )
      throw new Error(
        `Collection "${cap.name}" changed since this app was built. Review it again.`,
      );
    let compiledSource: string;
    try {
      compiledSource = await input.compileDataset(
        resolved.operationSource,
        resolved.revision.definition.operationsPath,
        input.signal,
      );
    } catch (error) {
      throw new DatasetCompileError(error);
    }
    current();
    const currentDb = await initializeAppDatabase(
      {
        schemaSql: resolved.schemaSql,
        tables: resolved.revision.definition.tables.map((table) => table.sqlName),
        signal: input.signal,
      },
      input.datasetRuntime,
    );
    current();
    dryDatasets.set(cap.datasetId, {
      resolved,
      compiledSource,
      currentDb,
      dbRevision: 0,
      chain: Promise.resolve(),
      receipts: new Map(),
    });
  }

  const checkedCollection = collectionCapability
    ? (() => {
        if (!collectionSchemaText)
          throw new Error("The Collection schema is unavailable. Prepare the app again.");
        const res = validateAppCollectionSchema(collectionSchemaText, collectionCapability, "dohc");
        if (!res.ok) throw new Error(res.message);
        return res.value;
      })()
    : undefined;
  const dryRecords: Array<{ path: string; bytes: Uint8Array }> = [];
  const dryCollectionReceipts = new Map<
    string,
    { payloadSha256: string; receipt: AppCollectionReceipt }
  >();
  const heldFor = (datasetId: string) =>
    member?.collections.find((entry) => entry.datasetId === datasetId);

  const datasetChangeListeners = new Set<() => void>();
  async function runOp(
    state: DryDatasetState,
    operation: { name: string; operationId: string; readOnly: boolean },
    held: ReturnType<typeof heldFor>,
    operationInput: JsonValue,
    signal: AbortSignal | undefined,
    requestId = nextRequestId(),
  ) {
    const named = held
      ? { access: held.access, helper: held.operations.length > 0 }
      : input.datasetCaller?.(state.resolved.revision.datasetId);
    const evaluated = await evaluateAppOperation(
      {
        source: state.compiledSource,
        operation: operation.name,
        caller: named
          ? { kind: "named", userId: "verify-member", grantId: "verify-member-grant", ...named }
          : { kind: "owner", userId: "verify-owner" },
        input: operationInput,
        nowMs: Date.now(),
        requestId,
        database: state.currentDb,
        tables: state.resolved.revision.definition.tables.map((table) => table.sqlName),
        readOnly: operation.readOnly,
        files: [],
        signal,
      },
      input.datasetRuntime,
    );
    const defined = state.resolved.revision.definition.operations.find(
      (item) => item.operationId === operation.operationId,
    );
    const undoRefusal = defined?.reversedBy !== undefined && missingUndo(defined, evaluated.result);
    if (undoRefusal) throw new AppBackendRuntimeError(undoRefusal);
    if (!operation.readOnly && evaluated.changed) {
      state.currentDb = evaluated.database;
      state.dbRevision++;
      for (const wake of [...datasetChangeListeners]) wake();
    }
    return evaluated.result;
  }

  // Seeded records use their own namespace, so an app's idempotencyKey never lands on one.
  function dryRecord(key: string, fields: Record<string, unknown>, at: number, seeded = false) {
    const derive = (label: string) =>
      createHash("sha256")
        .update(JSON.stringify([`dohc-verify-collection${seeded ? "-seed" : ""}-v1`, label, key]))
        .digest();
    const acceptanceId = `accepted_${derive("acceptance").toString("hex").slice(0, 32)}`;
    const path = `${collectionCapability!.collectionPath}/${acceptanceId}.md`;
    const bytes = new TextEncoder().encode(
      `---\n${JSON.stringify({ ...fields, id: `rec_${base32(derive("record")).slice(0, 26)}`, created_at: at, acceptance_id: acceptanceId })}\n---\n`,
    );
    return { acceptanceId, path, bytes, derive };
  }

  // Seed rows go straight into the temporary data: any schema field, whatever the app may submit.
  const seedCollection = collectionCapability && {
    ...collectionCapability,
    allowedFields: checkedCollection!.fields.map((field) => field.name),
    requiredFields: [],
  };
  const seededAt = Date.UTC(2026, 0, 1);
  const seedSignal =
    input.seed?.length || input.exampleData
      ? AbortSignal.any([input.signal, AbortSignal.timeout(input.timeoutMs ?? 10_000)])
      : input.signal;
  const seedDiagnostics: AppFrontendDiagnostic[] = [];
  const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
  const canSeedOp = (datasetId: string, operation: { name: string; access: string }) => {
    if (member) return Boolean(heldFor(datasetId)?.operations.includes(operation.name));
    if (input.datasetCaller)
      return (
        operation.access !== "owner" &&
        operation.access !== "webhook" &&
        input.datasetCaller(datasetId).access === "edit"
      );
    return true;
  };
  for (const [index, step] of (input.seed ?? []).entries()) {
    try {
      if (step.kind === "invoke") {
        const capability = selectDatasetCapability(datasetCapabilities, step.dataset);
        const state = dryDatasets.get(capability.datasetId)!;
        const operation = state.resolved.revision.definition.operations.find(
          (entry) => entry.name === step.operation,
        );
        if (!operation || operation.readOnly)
          throw new Error(`"${step.operation}" is not an action that adds or changes rows.`);
        if (!canSeedOp(capability.datasetId, operation))
          throw new Error(`This member cannot run "${operation.name}".`);
        const json = parseAppBackendJson(step.input === undefined ? {} : step.input);
        await runOp(state, operation, heldFor(capability.datasetId), json, seedSignal);
      } else {
        if (!seedCollection)
          throw new Error("This app has no document Collection to add records to.");
        const checked = validateAppCollectionCreateFields(
          parseAppBackendJson(step.fields),
          seedCollection,
          checkedCollection!,
        );
        if (!checked.ok) throw new Error(checked.message);
        dryRecords.push(dryRecord(`seed:${index}`, checked.value, seededAt, true));
      }
    } catch (error) {
      input.signal.throwIfAborted();
      throw new DryRunSeedError(`Seed step ${index + 1}: ${message(error)}`);
    }
  }
  if (input.exampleData) {
    for (const [datasetId, state] of dryDatasets) {
      const held = heldFor(datasetId);
      for (const example of datasetExamples(state.resolved, (op) => canSeedOp(datasetId, op))) {
        if (typeof example === "string") {
          seedDiagnostics.push(exampleDataSkipped(example));
          continue;
        }
        const before = { db: state.currentDb, revision: state.dbRevision };
        try {
          for (const row of example.rows)
            await runOp(state, example.operation, held, row.input, seedSignal, row.id);
        } catch (error) {
          input.signal.throwIfAborted();
          state.currentDb = before.db;
          state.dbRevision = before.revision;
          seedDiagnostics.push(exampleDataSkipped(`${example.operation.name}: ${message(error)}`));
        }
      }
    }
    // An app that reads no fields could not show made-up records.
    if (seedCollection && collectionCapability!.readFields.length) {
      const schema = checkedCollection!;
      const examples = documentExamples(schema, collectionCapability!);
      const records = (typeof examples === "string" ? [] : examples).flatMap((fields, n) => {
        const checked = validateAppCollectionCreateFields(fields, seedCollection, schema);
        const record = checked.ok && dryRecord(`example:${n}`, checked.value, seededAt, true);
        return record &&
          projectAppCollectionRecord(record.path, record.bytes, seedCollection, schema)
          ? [record]
          : [];
      });
      if (typeof examples === "string") seedDiagnostics.push(exampleDataSkipped(examples));
      else if (records.length < examples.length)
        seedDiagnostics.push(exampleDataSkipped("The made-up records do not fit this Collection."));
      else dryRecords.push(...records);
    }
  }
  current();

  const assertSession = (id: string, rev: number) => {
    if (id !== publicationId || rev !== authorityRevision)
      throw new Error("Verification session ended.");
  };

  const dryBackend: LocalAppLaunchBackend = {
    ...(input.checkBrowserPublication && {
      checkBrowserPublication: input.checkBrowserPublication,
    }),
    browserPublication(id) {
      if (id !== publicationId) throw new Error("Unknown verification publication.");
      return { authorityRevision, files };
    },
    assertBrowserPublication: assertSession,
    datasetRevisions(id, rev) {
      assertSession(id, rev);
      if (datasetCapabilities.length === 0) return null;
      return Object.fromEntries(
        datasetCapabilities.map((cap) => [
          cap.alias ?? "",
          dryDatasets.get(cap.datasetId)?.dbRevision ?? 0,
        ]),
      );
    },
    subscribeDatasetChanges(id, rev, onWake) {
      assertSession(id, rev);
      if (datasetCapabilities.length === 0) return () => {};
      datasetChangeListeners.add(onWake);
      return () => {
        datasetChangeListeners.delete(onWake);
      };
    },
    async readBrowserFile(_id, raw) {
      failBackend(
        "backend.file",
        raw.operation,
        "unsupported_in_dry_run",
        "backend.file is unavailable in empty dry-run verification.",
        "Verify uploaded file reads in a live Collection or guard empty dry-run file reads.",
        "Unsupported in dry-run verification.",
      );
    },
    async request(id, action, raw, signal) {
      if (id !== publicationId) throw new Error("Unknown verification publication.");
      const op = actionToBrokerOp(action);
      const rawOpName =
        raw && typeof raw === "object" && "operation" in raw && typeof raw.operation === "string"
          ? raw.operation
          : undefined;
      if (datasetCapabilities.length === 0 && !collectionCapability) {
        failBackend(
          op,
          rawOpName,
          "unconnected",
          `Unconnected app attempted ${op}.`,
          "Declare a dataset or collection binding in app.publish.json, or remove workspace data calls.",
          "This app is not approved for workspace data.",
        );
      }
      if (datasetCapabilities.length > 0) {
        const readOnlyPreview = candidate.versionId !== "main";
        // Generated forms check for an unfinished response at startup. The launch
        // host already parsed the attempt. Authorize its operation just like an
        // invoke, but never read or change the person's pending submissions.
        const lookup =
          action === "attempt" &&
          !readOnlyPreview &&
          raw !== null &&
          typeof raw === "object" &&
          "action" in raw &&
          (raw.action === "resume" || raw.action === "get");
        if (action === "upload" || (action === "attempt" && !lookup)) {
          failBackend(
            op,
            rawOpName,
            readOnlyPreview ? "operation_not_approved" : "unsupported_in_dry_run",
            readOnlyPreview ? PREVIEW_READ_ONLY : `${op} is unavailable in dry-run verification.`,
            readOnlyPreview
              ? "Merge this version into Main before testing writes, uploads, or attempts."
              : "Avoid file uploads and changes to pending submissions during dry-run verification.",
            readOnlyPreview ? PREVIEW_READ_ONLY : "Unsupported in dry-run verification.",
          );
        }
        if (action !== "invoke" && action !== "query" && !lookup) {
          failBackend(
            op,
            rawOpName,
            "operation_not_approved",
            `Dataset app attempted ${op}.`,
            "Use backend.invoke for Dataset-backed apps.",
            "This app is not approved for document Collection access.",
          );
        }
        let invocation = raw;
        if (lookup) {
          const { action: _lookup, ...identity } = raw;
          invocation = { ...identity, input: {}, idempotencyKey: "attempt" };
        }
        const parsed = parseAppBackendInvokeRequest(invocation);
        let selectedCapability: AppDatasetCapability;
        try {
          selectedCapability = selectDatasetCapability(datasetCapabilities, parsed.dataset);
        } catch (error) {
          const message =
            error instanceof Error ? error.message : "This Collection is not approved for the app.";
          failBackend(
            op,
            parsed.operation,
            "operation_not_approved",
            parsed.dataset
              ? `Collection alias "${parsed.dataset}" is not approved in app.publish.json.`
              : "Multi-Collection apps must pass a declared dataset alias on backend.invoke.",
            "Pass a declared dataset alias in backend.invoke or check datasets in app.publish.json.",
            message,
          );
        }
        const datasetState = dryDatasets.get(selectedCapability.datasetId)!;
        const operation = selectedCapability.operations.find(
          (item) => item.name === parsed.operation,
        );
        if (!operation || ((action === "query" || readOnlyPreview) && !operation.readOnly)) {
          const previewWrite = Boolean(operation && readOnlyPreview && !operation.readOnly);
          failBackend(
            op,
            parsed.operation,
            "operation_not_approved",
            previewWrite
              ? PREVIEW_READ_ONLY
              : operation
                ? `Read-only query attempted write operation "${parsed.operation}".`
                : `Operation "${parsed.operation}" is not in app.publish.json dataset.operationIds.`,
            previewWrite
              ? "Merge this version into Main to run write operations."
              : operation
                ? "Call write operations through useDatasetMutation or client.invoke instead of useDatasetQuery."
                : "Add the operation's operationId to dataset.operationIds in app.publish.json, or remove the call.",
            previewWrite ? PREVIEW_READ_ONLY : "This action is not approved for the app.",
          );
        }
        const held = heldFor(selectedCapability.datasetId);
        if (member && !held?.operations.includes(operation.name)) {
          failBackend(
            op,
            parsed.operation,
            "operation_not_approved",
            `This member cannot run "${parsed.operation}".`,
            "Grant the action to the member's level in the Collection's workspace defaults or with a data grant, or keep the app from calling it for members. Owner-only actions never run for members.",
            "This action is not approved for the app.",
          );
        }
        if (lookup) {
          if (operation.readOnly)
            failBackend(
              op,
              parsed.operation,
              "operation_not_approved",
              "Only write operations can have pending submissions.",
              "Use a declared write operation.",
              "This action cannot have pending submissions.",
            );
          return { attempt: null };
        }
        const restricted = selectedCapability.createFields?.find(
          (entry) => entry.operationId === operation.operationId,
        );
        if (restricted) {
          const reqInput = parsed.input;
          if (
            !reqInput ||
            typeof reqInput !== "object" ||
            Array.isArray(reqInput) ||
            Object.keys(reqInput).length !== 1 ||
            !Object.hasOwn(reqInput, "values") ||
            !reqInput.values ||
            typeof reqInput.values !== "object" ||
            Array.isArray(reqInput.values) ||
            Object.keys(reqInput.values).some((fieldId) => !restricted.fieldIds.includes(fieldId))
          ) {
            failBackend(
              "backend.invoke",
              parsed.operation,
              "operation_not_approved",
              `Operation "${parsed.operation}" submitted fields outside app.publish.json dataset.createFields.`,
              "Submit only the approved fieldIds under input.values, or update dataset.createFields in app.publish.json.",
              "This form cannot submit those fields.",
            );
          }
        }
        const runSerialized = datasetState.chain
          .catch(() => {})
          .then(async () => {
            const receiptKey = parsed.idempotencyKey;
            const payloadHash = sha256(JSON.stringify([operation.operationId, parsed.input]));
            const existing = !operation.readOnly
              ? datasetState.receipts.get(receiptKey)
              : undefined;
            if (existing) {
              if (existing.payloadSha256 !== payloadHash) {
                failBackend(
                  "backend.invoke",
                  parsed.operation,
                  "runtime_error",
                  `Reused idempotencyKey with a different payload for "${parsed.operation}".`,
                  "Use a fresh idempotencyKey for each distinct request payload.",
                  "Idempotency key reused with different payload.",
                );
              }
              return { ...existing.response, replayed: true };
            }
            try {
              const result = await runOp(datasetState, operation, held, parsed.input, signal);
              const response = { result, revision: datasetState.dbRevision, replayed: false };
              if (!operation.readOnly && datasetState.receipts.size < 256)
                datasetState.receipts.set(receiptKey, { payloadSha256: payloadHash, response });
              return response;
            } catch (error) {
              if (isAppBackendRuntimeError(error)) throw error;
              recordHint("backend.invoke", parsed.operation, {
                reasonCode: "runtime_error",
                diagnosticCode: "broker_runtime_error",
                detail: error instanceof Error ? error.message : "Dry-run operation failed.",
                remedy: "Fix the Collection operation error or input validation before retrying.",
              });
              throw new LocalAppUnavailableError("Dry-run backend operation failed.");
            }
          });
        datasetState.chain = runSerialized.then(
          () => {},
          () => {},
        );
        return runSerialized;
      }

      if (action === "list") {
        const listReq = raw as { limit?: unknown; afterPath?: unknown };
        if (!collectionCapability!.readFields.length) {
          failBackend(
            "collection.list",
            undefined,
            "operation_not_approved",
            "This app has no readFields declared in app.publish.json.",
            "Declare collection.readFields in app.publish.json or remove collection.list calls.",
            "This app cannot read its Collection.",
          );
        }
        if (!isAppCollectionPageRequest(listReq.limit, listReq.afterPath))
          throw new Error("Invalid collection page.");
        const limit = listReq.limit as number;
        const afterPath = listReq.afterPath as string | undefined;
        const ordered = [...dryRecords]
          .sort((a, b) => compareAppCollectionPaths(a.path, b.path))
          .filter(
            (item) =>
              afterPath === undefined || compareAppCollectionPaths(item.path, afterPath) > 0,
          );
        return pageAppCollectionRecords(
          ordered.slice(0, limit).map((item) => ({
            path: item.path,
            record: projectAppCollectionRecord(
              item.path,
              item.bytes,
              collectionCapability!,
              checkedCollection!,
            ),
          })),
          ordered.length > limit,
        );
      }
      if (action === "create") {
        const main = candidate.versionId === "main";
        if (!main || input.sharedCreates?.(collectionCapability!.collectionPath) === false) {
          const detail = main
            ? "This share doesn't give Edit access to the Collection's folder."
            : PREVIEW_READ_ONLY;
          failBackend(
            "collection.create",
            undefined,
            "operation_not_approved",
            detail,
            main
              ? "Test collection.create with a share that gives Edit access to the Collection's folder."
              : "Merge this version into Main before testing collection.create.",
            detail,
          );
        }
        const parsed = parseAppCollectionCreateRequest(raw);
        const payloadHash = sha256(
          JSON.stringify(
            Object.fromEntries(
              Object.entries(parsed.fields).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
            ),
          ),
        );
        const existing = dryCollectionReceipts.get(parsed.idempotencyKey);
        if (existing) {
          if (existing.payloadSha256 !== payloadHash)
            throw new Error("This response key was already used for another response.");
          return existing.receipt;
        }
        const checked = validateAppCollectionCreateFields(
          parsed.fields,
          collectionCapability!,
          checkedCollection!,
        );
        if (!checked.ok) {
          failBackend(
            "collection.create",
            undefined,
            "runtime_error",
            checked.message,
            "Ensure submitted fields match collection.yaml and allowedFields/requiredFields.",
            checked.message,
          );
        }
        const createdAt = Date.now();
        const record = dryRecord(parsed.idempotencyKey, checked.value, createdAt);
        dryRecords.push(record);
        const { acceptanceId, path, derive } = record;
        const receipt: AppCollectionReceipt = {
          kind: "accepted",
          acceptanceId,
          objectId: `dry_${derive("object").toString("hex").slice(0, 24)}`,
          path,
          momentId: `dry_${derive("moment").toString("hex").slice(0, 24)}`,
          acceptedAtMs: createdAt,
        };
        if (dryCollectionReceipts.size < 256)
          dryCollectionReceipts.set(parsed.idempotencyKey, { payloadSha256: payloadHash, receipt });
        return receipt;
      }
      failBackend(
        op,
        rawOpName,
        "operation_not_approved",
        `Document Collection app attempted ${op}.`,
        "Use collection.list and collection.create for document Collection apps.",
        "This app is not approved for Dataset access.",
      );
    },
  };

  const lifetime = new AbortController();
  const abortLifetime = () => lifetime.abort(input.signal.reason);
  input.signal.addEventListener("abort", abortLifetime, { once: true });
  const host = await createLocalAppLaunchHost({
    backend: dryBackend,
    lifetime: lifetime.signal,
    checkOnHandoff: !!input.checkBrowserPublication,
  });
  return {
    host,
    publicationId,
    consumeBackendHint,
    seedDiagnostics,
    async close() {
      datasetChangeListeners.clear();
      input.signal.removeEventListener("abort", abortLifetime);
      if (!lifetime.signal.aborted) lifetime.abort();
      await host.close().catch(() => {});
    },
  };
}
