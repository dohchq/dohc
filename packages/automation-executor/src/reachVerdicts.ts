import { z } from "zod";
import type { StepReach } from "./automationReach";

// The reach check (ADR 0012) answers for the editors a Collection has now.
// When an editor leaves, a step they could not have run by hand can become
// allowed without anyone changing it. Removing someone must never switch on
// what they wrote, so the executor keeps each step's last verdict (including
// the code digest observed while allowed). A step that was already allowed at
// the exact same definition and code files before narrowing resumes on its own;
// any other stopped step is held until a current editor confirms it.
//
// A share can also narrow reach. A switched-on step that could run and now
// cannot is marked narrowed, and a notice names it until someone dismisses it
// or the step's reach comes back. Verdicts carry a sequence number from a
// counter that only rises, so a confirmation or a dismissal applies only to
// the verdict the person saw, whatever the clock.
//
// A share link that wrote a Collection's automations and then stopped editing
// may have written a step before this computer ever checked it with the link
// as an editor. So a step that link could not have run waits once, whatever
// its last verdict, and the verdict remembers the link so a confirmation is
// not asked for again.
//
// Verdicts follow the automation host. A computer that hands over releases
// its verdicts with its Group handover, and the next host takes them before
// it runs anything, so a step stopped on one host stays stopped on the next.
// A host that starts with no verdicts to take, after a take over, cannot
// prove its own are current: in a workspace that was ever shared, it holds
// every step it would allow until a current editor confirms it.

export type ReachVerdict = "allowed" | "stopped" | "held";

export interface StoredReachVerdict {
  automationId: string;
  definitionHash: string;
  /** The step's place among the steps the reach check sees, or, with `recipient`, the step's place in the automation. */
  step: string;
  /**
   * A person a formula named, whose message the step sends, or a Collection
   * a code step named, whose records it changes. Each gets a verdict of its
   * own the first time a run names it. `id` is the person's user id or the
   * Collection's path.
   */
  recipient?: { id: string; name: string; action: "post" | "notify" | "change" | "find" };
  verdict: ReachVerdict;
  /** The editor whose reach stopped the step, kept while it is held. */
  stoppedFor: string | null;
  /** The step could run before reach narrowed, and nobody has dismissed its notice. */
  narrowed?: true;
  /** The step was already allowed at this exact definition and code digest before narrowing. */
  wasAllowed?: true;
  /** SHA-256 of referenced run-file code files when `wasAllowed` was captured ("" when none). */
  allowedCodeDigest?: string;
  /** The former links' evidence this step has already waited for, as "grant#generation". */
  accountedLinks?: readonly string[];
  /** The exact approval digest shown when an outbound HTTP step hold was issued. */
  httpApprovalDigest?: string;
  seq: number;
}

export const StoredReachVerdictSchema = z.object({
  automationId: z.string().min(1),
  definitionHash: z.string().min(1),
  step: z.string().min(1).max(512),
  verdict: z.enum(["allowed", "stopped", "held"]),
  stoppedFor: z.string().nullable(),
  narrowed: z.literal(true).optional(),
  wasAllowed: z.literal(true).optional(),
  allowedCodeDigest: z.string().max(64).optional(),
  accountedLinks: z.array(z.string().min(1)).optional(),
  httpApprovalDigest: z
    .string()
    .regex(/^[0-9a-f]{64}$/u)
    .optional(),
  seq: z.number().int().nonnegative(),
  recipient: z
    .object({
      id: z.string(),
      name: z.string(),
      action: z.enum(["post", "notify", "change", "find"]),
    })
    .optional(),
});

/**
 * What a release carries as `reach`, and what the next host takes: the
 * releasing computer's verdicts, the definitions whose history it could not
 * prove, by definitionKey, so the next host holds their unseen steps too,
 * `unprovenAll` while it could not prove any definition it had not seen,
 * and the Collections whose automations it could not list, where any
 * definition it had not seen waits as well.
 */
export interface ReachHandover {
  version: 2;
  verdicts: StoredReachVerdict[];
  unproven: string[];
  unprovenAll: boolean;
  unprovenFolders: string[];
  unprovenPaths: string[];
}

const ReachHandoverSchema = z.object({
  version: z.literal(2),
  verdicts: z.array(StoredReachVerdictSchema),
  unproven: z.array(z.string()),
  unprovenAll: z.boolean(),
  unprovenFolders: z.array(z.string()),
  unprovenPaths: z.array(z.string()),
});

/** What a release carried, or null when it carried none or nothing this computer can read. */
export function parseReachHandover(value: unknown): ReachHandover | null {
  const parsed = ReachHandoverSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** A definition's key among the unproven ones. */
export function definitionKey(automationId: string, hash: string): string {
  return JSON.stringify([automationId, hash]);
}

/**
 * The relay's last release or take over, as the next host reads it at its
 * generation: `generation` 0 for none, `reach` when a release left it for
 * this computer, and whether the workspace was ever shared.
 */
export interface ReachRelayRecord {
  generation: number;
  reach: ReachHandover | null;
  everShared: boolean;
}

/**
 * One step's verdict after the next host took the last host's: a step
 * stopped or held on either side stays so, and an allowed verdict counts
 * only where this computer has none. Both are for the same definition,
 * since the key names it.
 */
export function mergedReachVerdict(
  local: StoredReachVerdict | undefined,
  taken: StoredReachVerdict,
): StoredReachVerdict | undefined {
  if (local === undefined) return taken;
  if (taken.verdict === "held") {
    return local.verdict === "held" ? undefined : taken;
  }
  if (local.verdict === "stopped" && taken.verdict === "stopped") {
    if (
      local.wasAllowed === true &&
      (taken.wasAllowed !== true ||
        local.allowedCodeDigest === undefined ||
        taken.allowedCodeDigest !== local.allowedCodeDigest)
    ) {
      const { wasAllowed: _w, allowedCodeDigest: _d, ...cleared } = local;
      return cleared;
    }
    return undefined;
  }
  if (local.verdict === "allowed" && taken.verdict === "allowed") {
    if (
      local.allowedCodeDigest !== undefined &&
      taken.allowedCodeDigest !== local.allowedCodeDigest
    ) {
      const { allowedCodeDigest: _d, ...cleared } = local;
      return cleared;
    }
    return undefined;
  }
  if (local.verdict !== "allowed" || taken.verdict === "allowed") return undefined;
  return taken;
}

type Verdict = Pick<
  StoredReachVerdict,
  | "verdict"
  | "stoppedFor"
  | "narrowed"
  | "wasAllowed"
  | "allowedCodeDigest"
  | "accountedLinks"
  | "httpApprovalDigest"
>;

/**
 * The verdict to keep for one step, given its last one and what the roster
 * says now. `switchedOn` says whether its automation runs, so a step that
 * never ran is not announced as stopped. `codeDigest` is the SHA-256 of the
 * automation's referenced code files ("" when none, or undefined when unread);
 * a previously allowed step that was only narrowed without any definition or
 * code change auto-resumes when the editor leaves.
 */
export function nextReachVerdict(
  previous: Verdict | undefined,
  reach: StepReach,
  switchedOn: boolean,
  codeDigest?: string,
  allowUpdateCodeDigest = true,
): Verdict {
  const accounted = previous?.accountedLinks ?? [];
  const kept = accounted.length === 0 ? {} : { accountedLinks: accounted };
  if (!reach.allowed) {
    const narrowed =
      switchedOn &&
      (previous?.verdict === "allowed" ||
        (previous?.verdict === "stopped" && previous.narrowed === true));
    // Carry ONLY the code digest observed while enabled and allowed — never
    // a digest observed after an editor gained Edit access or while disabled.
    const priorCodeDigest = !switchedOn
      ? undefined
      : previous?.verdict === "allowed"
        ? previous.allowedCodeDigest
        : previous?.verdict === "stopped" && previous.wasAllowed === true
          ? previous.allowedCodeDigest
          : undefined;
    return {
      verdict: "stopped",
      stoppedFor: reach.person ?? null,
      ...(narrowed ? { narrowed: true } : {}),
      ...(priorCodeDigest !== undefined
        ? { wasAllowed: true, allowedCodeDigest: priorCodeDigest }
        : {}),
      ...kept,
    };
  }
  const formerStops = reach.formerStops ?? [];
  const accountedLinks = [
    ...new Set([...accounted, ...formerStops.map((stop) => stop.evidence)]),
  ].sort();
  const withLinks = accountedLinks.length === 0 ? {} : { accountedLinks };
  const unaccounted = formerStops.find((stop) => !accounted.includes(stop.evidence));
  if (previous?.verdict === "held") {
    return { verdict: "held", stoppedFor: previous.stoppedFor, ...withLinks };
  }
  if (unaccounted) return { verdict: "held", stoppedFor: unaccounted.name, ...withLinks };
  if (
    switchedOn &&
    previous?.verdict === "stopped" &&
    previous.wasAllowed === true &&
    codeDigest !== undefined &&
    previous.allowedCodeDigest === codeDigest
  ) {
    return {
      verdict: "allowed",
      stoppedFor: null,
      allowedCodeDigest: codeDigest,
      ...withLinks,
    };
  }
  if (previous?.verdict === "stopped") {
    return { verdict: "held", stoppedFor: previous.stoppedFor, ...withLinks };
  }
  // Only record or update allowedCodeDigest when the automation is switched on
  // and the roster is fresh; cached-roster checks preserve an existing digest
  // without trusting newly pulled code.
  const keptCode = !switchedOn
    ? {}
    : allowUpdateCodeDigest
      ? codeDigest !== undefined
        ? { allowedCodeDigest: codeDigest }
        : {}
      : previous?.verdict === "allowed" && previous.allowedCodeDigest !== undefined
        ? { allowedCodeDigest: previous.allowedCodeDigest }
        : {};
  return { verdict: "allowed", stoppedFor: null, ...keptCode, ...kept };
}

/** Whether two verdicts would be saved the same. */
export function sameReachVerdict(left: Verdict | undefined, right: Verdict): boolean {
  return (
    left?.verdict === right.verdict &&
    left.stoppedFor === right.stoppedFor &&
    left.narrowed === right.narrowed &&
    left.wasAllowed === right.wasAllowed &&
    left.allowedCodeDigest === right.allowedCodeDigest &&
    left.httpApprovalDigest === right.httpApprovalDigest &&
    (left.accountedLinks ?? []).join("\n") === (right.accountedLinks ?? []).join("\n")
  );
}

export function reachVerdictKey(
  automationId: string,
  definitionHash: string,
  step: string,
  recipient?: string,
): string {
  return JSON.stringify(
    recipient === undefined
      ? [automationId, definitionHash, step]
      : [automationId, definitionHash, step, recipient],
  );
}
