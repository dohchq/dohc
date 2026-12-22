import { z } from "zod";
import { parseAppBackendJson } from "@dohc/security-contract/app-backend";
import { parseAppCollectionCapability } from "@dohc/security-contract/app-publication";
import { SECRET_PREFIXES } from "@dohc/security-contract/secret-prefix";
import {
  APP_EXTERNAL_MAX_OPERATIONS,
  parseAppExternalOperation,
} from "@dohc/security-contract/app-external";
import {
  APP_DATASET_MAX_BINDINGS,
  parseAppDatasetCapability,
} from "@dohc/security-contract/dataset";

const id = z.string().min(1).max(200);
const memberId = z.string().min(1).max(128);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const canvasReference = z.string().regex(/^[a-zA-Z0-9_-]{43}$/);
const canvasApproval = z.strictObject({
  reference: canvasReference,
  generation: z.number().int().positive(),
  expectedCurrentPublicationId: hash.nullable(),
});
export const PublicationAgent = z.object({
  kind: z.literal("agent"),
  label: z.string().min(1).max(160).nullable(),
  labelSource: z.literal("agent-declared"),
});
const selector = z
  .object({ paths: z.array(z.string().min(1).max(1024)).min(1).max(100), versionId: z.null() })
  .strict();
const access = z.enum(["view", "comment", "edit"]);
const linkFacts = {
  shareId: id,
  grantId: id,
  selector,
  access,
  bearerWarning: z.string().min(1).max(512),
};
const OwnerAppCollectionCapability = z.unknown().transform((value, context) => {
  try {
    return parseAppCollectionCapability(value);
  } catch {
    context.addIssue({ code: "custom", message: "Invalid collection capability." });
    return z.NEVER;
  }
});
const OwnerAppCapability = z.unknown().transform((value, context) => {
  try {
    if (value && typeof value === "object" && "kind" in value && value.kind === "dataset")
      return parseAppDatasetCapability(value);
    return parseAppCollectionCapability(value);
  } catch {
    context.addIssue({ code: "custom", message: "Invalid app capability." });
    return z.NEVER;
  }
});
const OwnerAppExternalOperation = z.unknown().transform((value, context) => {
  try {
    return parseAppExternalOperation(value);
  } catch {
    context.addIssue({ code: "custom", message: "Invalid external operation." });
    return z.NEVER;
  }
});
const OwnerAppDatasetCapability = z.unknown().transform((value, context) => {
  try {
    return parseAppDatasetCapability(value);
  } catch {
    context.addIssue({ code: "custom", message: "Invalid dataset capability." });
    return z.NEVER;
  }
});
const externalOperations = z
  .array(OwnerAppExternalOperation)
  .min(1)
  .max(APP_EXTERNAL_MAX_OPERATIONS)
  .optional();
// approved: this device's authority still names the app. active: it can run now. pendingCreates: responses not yet confirmed saved or refused.
// A row with neither capability is an app that reaches no workspace data.
const localPublication = {
  publicationId: hash,
  authorityRevision: z.number().int().positive(),
  appRoot: z.string().min(1).max(1024),
  sourceRevision: hash,
  approved: z.boolean(),
  active: z.boolean(),
  versionId: id,
  external: externalOperations,
  // Present when the app asks for the daily work summary. on: its owner turned it on in this computer's window.
  workSummary: z.object({ on: z.boolean() }).strict().optional(),
  // Present when the app may send its owner's agent a message.
  agent: z.literal(true).optional(),
  // Present when a share link's visitors may sign in to the app.
  signIn: z.literal(true).optional(),
};
const LocalPublicationHistory = z
  .object({
    publicationId: hash,
    appRoot: z.string().min(1).max(1024),
    sourceRevision: hash,
    savedAtMs: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  })
  .strict();
const LocalPublication = z.union([
  z.object({ ...localPublication, datasetCapability: OwnerAppDatasetCapability }).strict(),
  z
    .object({
      ...localPublication,
      datasetCapabilities: z.array(OwnerAppDatasetCapability).min(2).max(APP_DATASET_MAX_BINDINGS),
    })
    .strict(),
  z
    .object({
      ...localPublication,
      collectionCapability: OwnerAppCollectionCapability,
      pendingCreates: z.number().int().nonnegative().max(1000),
    })
    .strict(),
  z.object(localPublication).strict(),
]);
const publication = {
  operatorTakedown: z
    .object({
      actor: z.literal("operator"),
      disabledAtMs: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
      reason: z.string().min(1).max(1024),
    })
    .optional(),
  approvalProvenance: z
    .object({
      agent: PublicationAgent.nullable(),
      selector: z.unknown(),
      access: access.nullable(),
      committedCandidateDigest: hash,
      sourceRevision: hash,
      capabilities: z.array(OwnerAppCapability).max(APP_DATASET_MAX_BINDINGS),
    })
    .optional(),
  publicationId: hash,
  authorityRevision: z.number().int().positive(),
  createdAtMs: z.number().int().positive().optional(),
  audience: z.enum(["link", "workspace"]),
  shareId: id,
  grantId: id.nullable(),
  active: z.boolean(),
  linkCurrent: z.boolean(),
  collectionCapability: z
    .union([OwnerAppCollectionCapability, z.literal("unavailable")])
    .nullable(),
  datasetCapabilities: z.union([
    z.array(OwnerAppDatasetCapability).max(APP_DATASET_MAX_BINDINGS),
    z.literal("unavailable"),
  ]),
  /** Effective dataset bindings on the server, resolved against datasetHost state at listing time. */
  datasetBindings: z
    .union([
      z
        .array(z.object({ datasetId: z.string().uuid(), active: z.boolean() }).strict())
        .max(APP_DATASET_MAX_BINDINGS),
      z.literal("unavailable"),
    ])
    .optional(),
};
const OwnerAppPublicationListRow = z.discriminatedUnion("manifestUnavailable", [
  z.object({
    ...publication,
    manifestUnavailable: z.literal(false),
    movedToRoot: z.string().min(1).max(1024).optional(),
    successorPublicationId: hash.optional(),
    appRoot: z.string().min(1).max(1024),
    sourceRevision: hash,
  }),
  z.object({ ...publication, manifestUnavailable: z.literal(true) }),
]);
const StagedAppCollectionSummary = z
  .object({
    alias: z.string().min(1).max(64).optional(),
    datasetId: z.string().uuid(),
    name: z.string().min(1).max(256),
    datasetPath: z.string().min(1).max(1024),
    action: z.enum(["create", "migrate", "unchanged"]),
    previousRevision: z.number().int().positive().optional(),
    targetRevision: z.number().int().positive(),
    targetRevisionSha256: hash,
    migrationPath: z.string().min(1).max(1024).nullable().optional(),
    applied: z.boolean(),
    tables: z
      .array(
        z
          .object({
            name: z.string().min(1).max(256),
            fields: z.array(z.string().min(1).max(256)).max(256),
          })
          .strict(),
      )
      .max(64)
      .optional(),
    changes: z
      .array(
        z
          .object({
            kind: z.string().min(1).max(64),
            summary: z.string().min(1).max(512),
          })
          .strict(),
      )
      .max(500)
      .optional(),
  })
  .strict();
export type StagedAppCollectionSummary = z.infer<typeof StagedAppCollectionSummary>;
const LikelySecrets = z
  .array(z.object({ path: z.string().min(1).max(1024), prefix: z.enum(SECRET_PREFIXES) }).strict())
  .max(512);
export const StagedAppSummary = z
  .object({
    stageId: z.string().uuid(),
    appRoot: z.string().min(1).max(1024),
    reviewDigest: hash,
    createdAtMs: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    sourceRevision: hash,
    sourcePaths: z.array(z.string().min(1).max(1024)).min(1).max(512),
    likelySecrets: LikelySecrets,
    collections: z.array(StagedAppCollectionSummary).max(APP_DATASET_MAX_BINDINGS),
    capabilities: z.array(OwnerAppCapability).max(APP_DATASET_MAX_BINDINGS),
    external: externalOperations,
    workSummary: z.literal(true).optional(),
    agent: z.literal(true).optional(),
    signIn: z.literal(true).optional(),
    externalNetwork: z.literal(true),
  })
  .strict();
export type StagedAppSummary = z.infer<typeof StagedAppSummary>;
function appPublicationAction<Shape extends z.ZodRawShape>(shape: Shape) {
  const names = Object.keys(shape);
  const action = (shape.action as { value?: string } | undefined)?.value ?? "";
  return z.strictObject(shape, {
    error: (issue) => {
      if (issue.code !== "unrecognized_keys") return undefined;
      const unknown = issue.keys.map((key) => JSON.stringify(key)).join(", ");
      return `Unrecognized key${issue.keys.length === 1 ? "" : "s"} ${unknown} for app action "${action}". Allowed fields: ${names.join(", ")}.`;
    },
  });
}

const APP_VERIFY_BROKER_OP = z.enum([
  "backend.invoke",
  "backend.attempt",
  "backend.upload",
  "backend.file",
  "backend.external",
  "collection.list",
  "collection.create",
  "host.copy",
  "host.print",
  "host.notice",
  "host.crashed",
  "host.openCollection",
  "host.workSummary",
  "host.openAccess",
  "host.askAgent",
  "host.openFile",
  "host.appUser",
  "host.signIn",
  "host.signOut",
  "unknown",
]);
const APP_VERIFY_OPERATION_NAME = z.string().regex(/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/);
const APP_VERIFY_REFUSAL_CODE = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);
const AppFrontendBackendExpectation = z
  .object({
    op: APP_VERIFY_BROKER_OP.optional(),
    operation: APP_VERIFY_OPERATION_NAME.optional(),
    status: z.number().int().min(100).max(599).optional(),
    refusalCode: APP_VERIFY_REFUSAL_CODE.optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.op !== undefined ||
      value.operation !== undefined ||
      value.status !== undefined ||
      value.refusalCode !== undefined,
    "Specify at least one of op, operation, status, or refusalCode.",
  );
const AppFrontendStep = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("waitFor"),
      selector: z.string().min(1).max(256),
      textIncludes: z.string().min(1).max(256).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("fill"),
      selector: z.string().min(1).max(256),
      value: z.string().max(1024),
    })
    .strict(),
  z
    .object({
      kind: z.literal("click"),
      selector: z.string().min(1).max(256),
      expectBackend: AppFrontendBackendExpectation.optional(),
    })
    .strict(),
]);
const APP_VERIFY_SEED_BYTES = 256 * 1024;
const AppFrontendSeedStep = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("invoke"),
      dataset: z.string().min(1).max(64).optional(),
      operation: APP_VERIFY_OPERATION_NAME,
      input: z.unknown().optional(),
    })
    .strict(),
  z.object({ kind: z.literal("record"), fields: z.record(z.string(), z.unknown()) }).strict(),
]);
export const AppFrontendBrokerCall = z
  .object({
    op: APP_VERIFY_BROKER_OP,
    operation: APP_VERIFY_OPERATION_NAME.optional(),
    status: z.number().int().min(100).max(599).nullable(),
    ok: z.boolean(),
    rejectedBy: z.enum(["broker", "backend"]).optional(),
    reasonCode: z
      .enum([
        "invalid_id",
        "duplicate_id",
        "unserializable",
        "payload_too_large",
        "invalid_keys",
        "rate_limited",
        "operation_not_approved",
        "unconnected",
        "unsupported_in_dry_run",
        "refused",
        "runtime_error",
      ])
      .optional(),
    refusalCode: APP_VERIFY_REFUSAL_CODE.optional(),
  })
  .strict();
export const AppFrontendDiagnostic = z
  .object({
    code: z.enum([
      "manifest_error",
      "missing_input",
      "input_outside_app_root",
      "compile_error",
      "dataset_binding_error",
      "collection_schema_error",
      "publication_not_ready",
      "member_cannot_open",
      "csp_violation",
      "page_exception",
      "unhandled_rejection",
      "console_error",
      "handshake_not_delivered",
      "broker_invalid_id",
      "broker_duplicate_id",
      "broker_unserializable",
      "broker_payload_too_large",
      "broker_invalid_keys",
      "broker_rate_limited",
      "broker_operation_not_approved",
      "broker_unconnected",
      "broker_unsupported_in_dry_run",
      "broker_runtime_error",
      "expected_backend_missing",
      "step_selector_not_found",
      "step_not_fillable",
      "step_not_clickable",
      "step_text_mismatch",
      "external_network_blocked",
      "verification_timeout",
      "collection_rules_unavailable",
      "collection_rules_not_shared",
      "collection_rules_as_shared",
      "seed_error",
      "example_data_skipped",
    ]),
    severity: z.enum(["error", "warning"]),
    detail: z.string().min(1).max(240).optional(),
    path: z.string().min(1).max(1024).optional(),
    line: z.number().int().positive().optional(),
    column: z.number().int().positive().optional(),
    directive: z.string().min(1).max(64).optional(),
    errorName: z.string().min(1).max(64).optional(),
    op: APP_VERIFY_BROKER_OP.optional(),
    operation: APP_VERIFY_OPERATION_NAME.optional(),
    stepIndex: z.number().int().nonnegative().optional(),
    remedy: z.string().min(1).max(320),
  })
  .strict();
export const AppFrontendStepResult = z
  .object({
    index: z.number().int().nonnegative(),
    kind: z.enum(["waitFor", "fill", "click"]),
    ok: z.boolean(),
    code: AppFrontendDiagnostic.shape.code.optional(),
    remedy: z.string().min(1).max(320).optional(),
  })
  .strict();
export type AppFrontendBackendExpectation = z.infer<typeof AppFrontendBackendExpectation>;
export type AppFrontendStep = z.infer<typeof AppFrontendStep>;
export type AppFrontendSeedStep = z.infer<typeof AppFrontendSeedStep>;
export type AppFrontendBrokerCall = z.infer<typeof AppFrontendBrokerCall>;
export type AppFrontendDiagnostic = z.infer<typeof AppFrontendDiagnostic>;
export type AppFrontendStepResult = z.infer<typeof AppFrontendStepResult>;

export const PrepareLocalAppRequest = appPublicationAction({
  action: z.literal("prepareLocal"),
  workspaceId: id,
  appRoot: z.string().min(1).max(1024),
  versionId: id.optional(),
});
const LinkReads = z
  .array(
    z
      .object({
        operationId: z.string().uuid(),
        fieldIds: z.array(z.string().uuid()).max(128),
      })
      .strict(),
  )
  .max(128);
// deploy and rollback name the live link only when the app has more than one.
const deployFields = {
  shareId: id.optional(),
  grantId: id.optional(),
  approvalId: z.string().uuid().optional(),
  candidateDigest: hash.optional(),
  expectedCurrentPublicationId: hash.optional(),
  agentLabel: z.string().min(1).max(160).optional(),
};
type DeployFields = Partial<
  Record<"shareId" | "grantId" | "approvalId" | "candidateDigest", string>
>;
const oneLink = [
  (value: DeployFields) => (value.shareId === undefined) === (value.grantId === undefined),
  'Specify both "shareId" and "grantId", or neither.',
] as const;
const confirmed = [
  (value: DeployFields) =>
    (value.approvalId === undefined) === (value.candidateDigest === undefined),
  'Confirm a review with both its "approvalId" and "candidateDigest".',
] as const;

const APP_PUBLICATION_REQUEST_OPTIONS = [
  appPublicationAction({
    action: z.literal("verifyFrontend"),
    workspaceId: id,
    appRoot: z.string().min(1).max(1024).optional(),
    publicationId: hash.optional(),
    memberId: memberId.optional(),
    versionId: id.optional(),
    expectStartupBackend: z.array(AppFrontendBackendExpectation).max(8).optional(),
    steps: z.array(AppFrontendStep).max(20).optional(),
    timeoutMs: z.number().int().min(1000).max(30_000).optional(),
    seed: z
      .array(AppFrontendSeedStep)
      .max(50)
      .refine((seed) => {
        try {
          return !!parseAppBackendJson(seed, APP_VERIFY_SEED_BYTES);
        } catch {
          return false;
        }
      }, `Keep "seed" under ${APP_VERIFY_SEED_BYTES} bytes of plain JSON.`)
      .optional(),
    exampleData: z.boolean().optional(),
    // A Personal app in your Personal app folder, not an app in the shared folder.
    personal: z.literal(true).optional(),
  })
    .refine(
      (value) => (value.appRoot !== undefined) !== (value.publicationId !== undefined),
      'Specify exactly one of "appRoot" or "publicationId" for verifyFrontend.',
    )
    .refine(
      (value) => value.personal === undefined || value.appRoot !== undefined,
      'Specify "personal" only with the "appRoot" of a Personal app.',
    )
    .refine(
      (value) => value.memberId === undefined || value.publicationId !== undefined,
      'Specify "memberId" only with the "publicationId" of a workspace app.',
    ),
  appPublicationAction({
    action: z.literal("readiness"),
    workspaceId: id,
    publicationId: hash,
    memberId: memberId.optional(),
  }),
  appPublicationAction({
    action: z.literal("createLink"),
    workspaceId: id,
    appRoot: z.string().min(1).max(1024),
    paths: selector.shape.paths.optional(),
    access: access.default("view"),
    operationId: z.string().uuid(),
    agentLabel: z.string().min(1).max(160).optional(),
  }),
  appPublicationAction({
    action: z.literal("personalFolder"),
    workspaceId: id,
    open: z.boolean().optional(),
  }),
  appPublicationAction({
    action: z.literal("offer"),
    workspaceId: id,
    appRoot: z.string().min(1).max(1024),
    operationId: z.string().uuid(),
  }),
  appPublicationAction({
    action: z.literal("listLocal"),
    workspaceId: id,
    appRoot: z.string().min(1).max(1024),
    versionId: id.optional(),
  }),
  appPublicationAction({
    action: z.literal("checkLocal"),
    workspaceId: id,
    appRoot: z.string().min(1).max(1024),
    versionId: id.optional(),
    sourceIfApproved: z.boolean().optional(),
  }),
  PrepareLocalAppRequest,
  appPublicationAction({
    action: z.literal("stage"),
    workspaceId: id,
    appRoot: z.string().min(1).max(1024),
    migrations: z
      .record(z.string().min(1).max(1024), z.string().min(1).max(1024))
      .refine((value) => Object.keys(value).length <= APP_DATASET_MAX_BINDINGS, {
        message: `At most ${APP_DATASET_MAX_BINDINGS} migration paths may be supplied.`,
      })
      .optional(),
    agentLabel: z.string().min(1).max(160).optional(),
  }),
  appPublicationAction({
    action: z.literal("listStaged"),
    workspaceId: id,
    appRoot: z.string().min(1).max(1024).optional(),
  }),
  appPublicationAction({
    action: z.literal("approveStaged"),
    workspaceId: id,
    stageId: z.string().uuid(),
    reviewDigest: hash,
    agentLabel: z.string().min(1).max(160).optional(),
  }),
  appPublicationAction({
    action: z.literal("discardStaged"),
    workspaceId: id,
    stageId: z.string().uuid(),
  }),
  appPublicationAction({
    action: z.literal("updateIsland"),
    workspaceId: id,
    check: z.boolean().optional(),
  }),
  appPublicationAction({
    action: z.literal("launchLocal"),
    workspaceId: id,
    publicationId: hash,
  }),
  appPublicationAction({
    action: z.literal("list"),
    workspaceId: id,
    canvasGrantId: id.optional(),
    appRoot: z.string().min(1).max(1024).optional(),
    cursor: hash.optional(),
  }).refine(
    (value) => !value.canvasGrantId || (!value.appRoot && !value.cursor),
    "List a canvas grant without appRoot or cursor.",
  ),
  appPublicationAction({
    action: z.literal("prepare"),
    workspaceId: id,
    appRoot: z.string().min(1).max(1024),
    audience: z.literal("workspace").optional(),
    canvas: canvasApproval.optional(),
    shareId: id.optional(),
    grantId: id.optional(),
  }).refine(
    (value) =>
      value.audience === "workspace"
        ? value.shareId === undefined && value.grantId === undefined && !value.canvas
        : value.shareId !== undefined && value.grantId !== undefined,
    'Specify "shareId" and "grantId" for a link or canvas, or "audience": "workspace" without them.',
  ),
  appPublicationAction({
    action: z.literal("approve"),
    workspaceId: id,
    approvalId: z.string().uuid(),
    candidateDigest: hash,
    agentLabel: z.string().min(1).max(160).optional(),
    linkReads: LinkReads.optional(),
  }),
  appPublicationAction({
    action: z.literal("deploy"),
    workspaceId: id,
    appRoot: z.string().min(1).max(1024),
    operationId: z.string().uuid(),
    ...deployFields,
    linkReads: LinkReads.optional(),
  })
    .refine(...oneLink)
    .refine(...confirmed),
  appPublicationAction({
    action: z.literal("rollback"),
    workspaceId: id,
    appRoot: z.string().min(1).max(1024),
    publicationId: hash.optional(),
    ...deployFields,
  })
    .refine(...oneLink)
    .refine(...confirmed),
  appPublicationAction({
    action: z.literal("cancel"),
    workspaceId: id,
    approvalId: z.string().uuid(),
  }),
  appPublicationAction({
    action: z.literal("withdraw"),
    workspaceId: id,
    publicationId: hash,
    expectedAuthorityRevision: z.number().int().positive(),
  }),
  appPublicationAction({
    action: z.literal("revokeCollection"),
    workspaceId: id,
    publicationId: hash,
    expectedAuthorityRevision: z.number().int().positive(),
  }),
  appPublicationAction({
    action: z.literal("reviewReactivation"),
    workspaceId: id,
    publicationId: hash,
  }),
  appPublicationAction({
    action: z.literal("users"),
    workspaceId: id,
    shareId: id,
    afterAppUserId: z.string().uuid().optional(),
    limit: z.number().int().min(1).max(100).default(100),
  }),
  appPublicationAction({
    action: z.literal("removeUser"),
    workspaceId: id,
    shareId: id,
    appUserId: z.string().uuid(),
  }),
] as const;

const APP_PUBLICATION_ACTIONS = APP_PUBLICATION_REQUEST_OPTIONS.map(
  (option) => option.shape.action.value,
);

export const OwnerAppPublicationRequest = z.discriminatedUnion(
  "action",
  APP_PUBLICATION_REQUEST_OPTIONS,
  {
    error: (issue) =>
      issue.code === "invalid_union"
        ? `Unsupported app publication action. Valid actions: ${APP_PUBLICATION_ACTIONS.join(", ")}.`
        : undefined,
  },
);
export type OwnerAppPublicationRequest = z.infer<typeof OwnerAppPublicationRequest>;
/** The app actions a member may run in a joined workspace, for their Personal apps. */
export const PERSONAL_APP_ACTIONS: ReadonlySet<OwnerAppPublicationRequest["action"]> = new Set([
  "personalFolder",
  "offer",
  "prepareLocal",
  "approve",
  "cancel",
  "listLocal",
  "checkLocal",
  "launchLocal",
  "verifyFrontend",
  "withdraw",
]);
/** Whether a request is for a Personal app, which lives in the Personal app folder. */
export function isPersonalAppRequest(request: OwnerAppPublicationRequest) {
  return (
    PERSONAL_APP_ACTIONS.has(request.action) &&
    (request.action !== "verifyFrontend" || request.personal === true)
  );
}
const collectionAccess = z.enum(["view", "comment", "edit"]);
export const AppReadiness = z
  .object({
    kind: z.literal("readiness"),
    publicationId: hash,
    authorityRevision: z.number().int().positive(),
    appRoot: z.string().min(1).max(1024),
    sourceRevision: hash,
    state: z.enum(["active", "withdrawn", "taken-down", "membership-changed"]),
    collections: z
      .array(
        z
          .object({
            datasetId: z.string().uuid(),
            alias: z.string().min(1).max(64).optional(),
            name: z.string().min(1).max(256),
            state: z.enum([
              "ready",
              "needs-approval",
              "unbound",
              "archived",
              "inactive",
              "missing",
            ]),
          })
          .strict(),
      )
      .max(APP_DATASET_MAX_BINDINGS),
    members: z
      .array(
        z
          .object({
            memberId,
            name: z.string().max(256).nullable(),
            opens: z.boolean(),
            reason: z
              .enum(["outside-app-folder", "no-collection-access", "app-unavailable"])
              .optional(),
            collections: z
              .array(
                z
                  .object({
                    datasetId: z.string().uuid(),
                    access: collectionAccess,
                    operations: z.array(z.string().min(1).max(128)).max(128),
                  })
                  .strict(),
              )
              .max(APP_DATASET_MAX_BINDINGS),
          })
          .strict(),
      )
      .max(100),
    membersIncomplete: z.literal(true).optional(),
  })
  .strict();
export type AppReadiness = z.infer<typeof AppReadiness>;
const PreparedApp = z
  .object({
    kind: z.literal("prepared"),
    approvalId: z.string().uuid(),
    candidateDigest: hash,
    appRoot: z.string().min(1).max(1024),
    versionId: id,
    sourceRevision: hash,
    audience: z
      .union([
        z
          .object({
            shareId: id,
            grantId: id,
            selector: z.object({ paths: z.array(z.string()), versionId: id.nullable() }).strict(),
            access,
          })
          .strict(),
        z.literal("workspace"),
      ])
      .optional(),
    sourcePaths: z.array(z.string().min(1).max(1024)).min(1).max(512),
    likelySecrets: LikelySecrets,
    capabilities: z.array(OwnerAppCapability).max(APP_DATASET_MAX_BINDINGS),
    external: externalOperations,
    workSummary: z.literal(true).optional(),
    agent: z.literal(true).optional(),
    signIn: z.literal(true).optional(),
    externalNetwork: z.literal(true),
    local: z.literal(true).optional(),
  })
  .strict();
export const OwnerAppPublicationResult = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("frontendVerified"),
      ok: z.boolean(),
      stage: z.enum(["compile", "runtime", "steps", "complete"]),
      target: z.discriminatedUnion("kind", [
        z
          .object({
            kind: z.literal("candidate"),
            appRoot: z.string().min(1).max(1024),
            sourceRevision: hash.optional(),
          })
          .strict(),
        z
          .object({
            kind: z.literal("publication"),
            publicationId: hash,
            appRoot: z.string().min(1).max(1024),
            authorityRevision: z.number().int().positive(),
            audience: z.literal("workspace").optional(),
            memberId: memberId.optional(),
          })
          .strict(),
      ]),
      startupOk: z.boolean(),
      stepsOk: z.boolean(),
      handshake: z
        .object({
          delivered: z.boolean(),
          messageCount: z.number().int().nonnegative(),
        })
        .strict(),
      brokerCalls: z.array(AppFrontendBrokerCall).max(64),
      steps: z.array(AppFrontendStepResult).max(20),
      diagnostics: z.array(AppFrontendDiagnostic).max(64),
      externalRequestsBlocked: z.number().int().nonnegative(),
    })
    .strict(),
  z
    .object({ kind: z.literal("linkCreated"), ...linkFacts, url: z.string().url().max(4096) })
    .strict(),
  z.object({ kind: z.literal("urlUnavailable"), ...linkFacts }).strict(),
  z
    .object({
      kind: z.literal("localLaunched"),
      publicationId: hash,
      url: z.string().url().max(4096),
    })
    .strict(),
  z
    .object({
      kind: z.literal("localListed"),
      publications: z.array(LocalPublication).max(64),
      history: z.array(LocalPublicationHistory).max(16).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("personalFolder"),
      path: z.string().min(1).max(4096),
      apps: z.array(z.object({ appRoot: z.string().min(1).max(1024) }).strict()).max(512),
    })
    .strict(),
  // A Personal app sent to the canvas's owner as a change proposal. folder is where it lands if they accept.
  z
    .object({
      kind: z.literal("offered"),
      proposalId: id,
      state: z.enum(["open", "accepted", "declined", "withdrawn"]),
      folder: z.string().min(1).max(1024),
      sourcePaths: z.array(z.string().min(1).max(1024)).min(1).max(512),
    })
    .strict(),
  // An app's review state on this computer. review compares the approval with the source now: "unapproved" without an
  // approval, "unchecked" when the source could not be read, "approved" when it matches, "changed" once it differs.
  // approval is the row this device still approves; ended are this app's rows it no longer approves. source is what
  // prepareLocal would capture now, absent when unread; sourceError says why reading it failed. staged is the staged
  // review that waits, if any.
  z
    .object({
      kind: z.literal("localChecked"),
      appRoot: z.string().min(1).max(1024),
      review: z.enum(["unapproved", "unchecked", "approved", "changed"]),
      approval: LocalPublication.nullable(),
      ended: z.array(LocalPublication).max(64),
      history: z.array(LocalPublicationHistory).max(16).optional(),
      source: z
        .object({
          sourceRevision: hash,
          sourcePaths: z.array(z.string().min(1).max(1024)).min(1).max(512),
        })
        .strict()
        .optional(),
      sourceError: z.string().min(1).max(1024).optional(),
      staged: StagedAppSummary.optional(),
    })
    .strict(),
  z.object({
    kind: z.literal("listed"),
    publications: z.array(OwnerAppPublicationListRow).max(25),
    nextCursor: hash.nullable(),
  }),
  z.object({ kind: z.literal("listUnavailable") }).strict(),
  z.strictObject({
    kind: z.literal("canvasApps"),
    generation: z.number().int().positive(),
    apps: z.array(
      z.strictObject({
        reference: canvasReference,
        publicationId: hash,
        authorityRevision: z.number().int().positive(),
      }),
    ),
  }),
  PreparedApp.pick({
    approvalId: true,
    candidateDigest: true,
    appRoot: true,
    sourceRevision: true,
    capabilities: true,
  }).extend({
    kind: z.literal("canvasPrepared"),
    canvas: canvasApproval,
    shareId: id,
    grantId: id,
    externalNetwork: z.literal(false),
  }),
  AppReadiness,
  PreparedApp,
  // Only a window inspecting a local app can receive the hash of a repairable entry.
  z.strictObject({ kind: z.literal("missingDoctype"), contentHash: hash }),
  z
    .object({
      kind: z.literal("openingAccess"),
      candidateDigest: hash,
      capabilities: z.array(OwnerAppCapability).max(APP_DATASET_MAX_BINDINGS),
    })
    .strict(),
  z
    .object({
      kind: z.literal("deployed"),
      first: z.boolean(),
      // The app matched its live version, so nothing was published.
      unchanged: z.literal(true).optional(),
      publicationId: hash,
      authorityRevision: z.number().int().positive(),
      previousPublicationId: hash.nullable(),
      appQuery: z.string().max(256),
      // Only when deploy created the link: a bearer credential, returned once.
      appUrl: z.string().url().max(4096).optional(),
      access,
      bearerWarning: z.string().max(512).optional(),
      verification: z
        .object({ ok: z.literal(true), diagnostics: z.array(AppFrontendDiagnostic).max(64) })
        .strict(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("deployReview"),
      reason: z.enum([
        "firstPublish",
        "capabilitiesChanged",
        "likelySecrets",
        "collectionAuthorityChanged",
      ]),
      approvalId: z.string().uuid(),
      candidateDigest: hash,
      review: PreparedApp.omit({ kind: true, approvalId: true, candidateDigest: true }),
      changes: z
        .object({
          addedDatasetIds: z.array(id).max(APP_DATASET_MAX_BINDINGS),
          changedDatasetIds: z.array(id).max(APP_DATASET_MAX_BINDINGS),
          addedOperationNames: z.record(id, z.array(z.string().max(256)).max(128)),
        })
        .strict()
        .optional(),
      likelySecrets: LikelySecrets.optional(),
      expiresAtMs: z.number().int().positive(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("rolledBack"),
      publicationId: hash,
      authorityRevision: z.number().int().positive(),
      replacedPublicationId: hash,
      appQuery: z.string().max(256),
    })
    .strict(),
  z.object({ kind: z.literal("needsSync"), reason: z.string().min(1).max(512) }).strict(),
  z.object({ kind: z.literal("cancelled") }).strict(),
  z
    .object({
      kind: z.literal("published"),
      publicationId: z.string().regex(/^[a-f0-9]{64}$/),
      authorityRevision: z.number().int().positive(),
      local: z.literal(true).optional(),
      appQuery: z.string().max(256).optional(),
      access: access.optional(),
      bearerWarning: z.string().max(512).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("withdrawn"),
      publicationId: hash,
      authorityRevision: z.number().int().positive(),
    })
    .strict(),
  // Authority ended, but responses admitted earlier may still be saved. Withdraw again at this revision to confirm.
  z
    .object({
      kind: z.literal("withdrawalUnconfirmed"),
      publicationId: hash,
      authorityRevision: z.number().int().positive(),
      unresolvedCreates: z.number().int().positive().max(1000),
    })
    .strict(),
  z
    .object({
      kind: z.literal("collectionRevoked"),
      publicationId: hash,
      authorityRevision: z.number().int().positive(),
    })
    .strict(),
  z.object({ kind: z.literal("staged"), stage: StagedAppSummary }).strict(),
  z
    .object({
      kind: z.literal("islandUpdate"),
      state: z.enum(["none", "current", "available"]),
      // Files the island's newer release has, but its Collection still waits for approval.
      finish: z.boolean().optional(),
      notes: z.array(z.string().min(1).max(280)).max(64).optional(),
      // Shipped files the person changed, which the update replaces. History keeps their copies.
      changed: z.array(z.string().min(1).max(1024)).max(256).optional(),
      refusal: z.string().min(1).max(512).optional(),
      stage: StagedAppSummary.optional(),
    })
    .strict(),
  z.object({ kind: z.literal("stagedListed"), stages: z.array(StagedAppSummary).max(16) }).strict(),
  z
    .object({
      kind: z.literal("stagedApproved"),
      stageId: z.string().uuid(),
      publicationId: hash,
      authorityRevision: z.number().int().positive(),
      collectionsApplied: z
        .array(
          z
            .object({
              datasetId: z.string().uuid(),
              action: z.enum(["create", "migrate"]),
              revision: z.number().int().positive(),
              revisionSha256: hash,
            })
            .strict(),
        )
        .max(APP_DATASET_MAX_BINDINGS),
    })
    .strict(),
  z.object({ kind: z.literal("stagedDiscarded"), stageId: z.string().uuid() }).strict(),
  z
    .object({
      kind: z.literal("appUsers"),
      users: z
        .array(
          z
            .object({
              appUserId: z.string().uuid(),
              email: z.string().min(3).max(254),
              createdAtMs: z.number().int().nonnegative(),
            })
            .strict(),
        )
        .max(100),
      nextAppUserId: z.string().uuid().optional(),
    })
    .strict(),
  z.object({ kind: z.literal("appUserRemoved"), appUserId: z.string().uuid() }).strict(),
]);
export type OwnerAppPublicationResult = z.infer<typeof OwnerAppPublicationResult>;
