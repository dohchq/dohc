import { WORKSPACE_POLICY_PATHS } from "@dohc/security-contract/effective-policy";
import { isValidShareVersionId, SHARE_ACCESS_VALUES } from "@dohc/security-contract/share-selector";
import { isSafeRelativePath } from "@dohc/workspace-contracts/workspace-paths";
import { z } from "zod";
import {
  utf8ByteLength,
  WORKSPACE_TEXT_EDITOR_MAX_BYTES,
  workspaceTextLimitReason,
} from "../../workspaces/workspaceTextLimits";

export const OPAQUE_ID = z.string().min(1).max(200);

// Length caps: IPC payloads are untrusted; bound every renderer-supplied
// string so a hostile/buggy caller cannot cause memory/latency pressure.
// workspaceId doubles as the dohc-file:// URL HOSTNAME, so it must be
// hostname-safe and lowercase (URL hostnames lowercase silently — a
// case-variant id would break asset serving or alias another workspace).
// Our own ids are UUIDs; a foreign manifest with any other shape is rejected
// at attach time with a visible error.
export const WORKSPACE_ID = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[a-z0-9][a-z0-9-]*$/, "workspace id must be lowercase alphanumeric/hyphens");
export const Sha256Hex = z.string().regex(/^[0-9a-f]{64}$/u);
export const PATH_STRING = z.string().min(1).max(4096);
export const SAFE_RELATIVE_PATH = PATH_STRING.refine(
  isSafeRelativePath,
  "path must be a safe workspace-relative path",
);
export const WORKSPACE_EDITOR_TEXT = z.string().superRefine((text, ctx) => {
  const observedBytes = utf8ByteLength(text);
  if (observedBytes <= WORKSPACE_TEXT_EDITOR_MAX_BYTES) return;
  ctx.addIssue({
    code: "custom",
    message: workspaceTextLimitReason(observedBytes),
  });
});

// The engine stores up to 10 MiB of UTF-8 per text body (MAX_TEXT_BYTES).
// Each UTF-16 code unit costs at least one UTF-8 byte, so this IPC character
// ceiling admits every stored body. The engine still checks combined resolutions
// in bytes, and the encoded request must fit the negotiated frame. WireLimits
// defaults to 14 MiB each for a frame and a single string.
//
// The daemon budgets encoded responses separately. For example, when a conflict
// row exceeds 8 MiB minus 64 KiB of envelope space, it withholds the side bodies.
// By default listTextConflicts reads those bodies back by digest with readTextBlob.
export const ENGINE_TEXT_MAX_CHARS = 10 * 1024 * 1024;
export function engineStoredText(label: string) {
  return z.string().superRefine((text, ctx) => {
    if (text.length <= ENGINE_TEXT_MAX_CHARS) return;
    ctx.addIssue({
      code: "custom",
      message:
        `${label} is ${text.length} characters; the IPC bridge carries at most ` +
        `${ENGINE_TEXT_MAX_CHARS} characters (the engine's 10 MiB UTF-8 text cap)`,
    });
  });
}

export const SITE_ROOT_STRING = PATH_STRING.refine(
  (value) => value === "." || isSafeRelativePath(value),
  "site root must be a safe workspace-relative path",
);

// The level a recipient holds on a path/version share, from the same
// one place the relay and the engine read it. All three levels read the same
// files. At comment and edit the relay accepts chat about those files, but
// the desktop refuses every chat write in a received share (`chatWrites.ts`).
// Only edit opens file writes (`shareViewTakesLocalWrites`).
// The chat grant's own binary access is a different field.
export const SHARE_ACCESS = z.enum(SHARE_ACCESS_VALUES);
// The relay's own rule, so this side reads no version id the relay would refuse.
export const SHARE_VERSION_ID = z.string().refine(isValidShareVersionId);
export type ShareAccess = z.infer<typeof SHARE_ACCESS>;

export const WorkspaceIdPayload = z.object({
  workspaceId: WORKSPACE_ID,
});
export type WorkspaceIdPayload = z.infer<typeof WorkspaceIdPayload>;

export const WORKSPACE_TEXT_CONTENT_HASH = z
  .string()
  .regex(/^[a-f0-9]{64}$/, "content hash must be a lowercase SHA-256 digest");

export const RetainedCopiesSummary = z.object({
  count: z.number().int().nonnegative(),
  bytes: z.number().int().nonnegative(),
});
export type RetainedCopiesSummary = z.infer<typeof RetainedCopiesSummary>;

// Display only. This token grants no workspace or author authority.
export const ActorPresentation = z.object({
  group: z.string(),
  hue: z.enum(["rust", "amber", "teal", "blue", "indigo", "plum", "rose"]).nullable(),
  self: z.boolean(),
  // The Settings agent that wrote your agent's message. Its Settings color wins over `hue`.
  agentId: z.string().min(1).max(64).optional(),
  // A connected agent, writing outside a run dohc started: it takes the plug.
  // "unknown" is an agent post that came through a share, which serves no run
  // id, so it could be either kind. It takes the plug and claims no kind.
  connected: z.union([z.literal(true), z.literal("unknown")]).optional(),
});
export type ActorPresentation = z.infer<typeof ActorPresentation>;
// The workspace's rules for which files History tracks and who sees them,
// and the folder that holds them.
export const WorkspacePolicyPath = z.enum(WORKSPACE_POLICY_PATHS);
export type WorkspacePolicyPath = z.infer<typeof WorkspacePolicyPath>;

// A personal agent's id, as the relay names it.
export const PERSONAL_AGENT_ID = /^p-[a-z2-7]{26}$/u;

export const EMAIL_STRING = z.email().max(320);

export const USAGE_COUNT = z.number().int().nonnegative();
export const RelayWorkspaceId = z.string().min(1).max(256);
