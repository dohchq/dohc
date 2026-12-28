import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { lstat, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { createPrivateDraftActions } from "./privateDraftActions";
import { enrolledDraftStamps, mayHaveDraftOwner } from "./privateDraftEnrollment";
import {
  type PrivateDraft,
  type PrivateDraftAction,
  type PrivateDraftInventory,
  type PrivateDraftPhase,
  type PrivateDraftTarget,
} from "./privateDraftLifecycle";
import { folderIdentity, folderIdentityKey } from "./workspaceRootIdentity";

const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const hex = (length: number) =>
  z
    .string()
    .length(length)
    .regex(/^[a-f0-9]+$/);
const record = z
  .object({
    path: z.string().min(1),
    atMs: z.number().int(),
    rescue: z.boolean(),
    dacl: z.string().min(1),
    fileId: z.string().regex(/^[a-f0-9]{16}-[a-f0-9]{32}$/),
    workspace: z.string().min(1),
    binding: hex(64),
    stamp: hex(32),
    nonce: hex(32),
    staged: z.string(),
    sha256: hex(64),
    size: z.number().int().nonnegative(),
  })
  .strict();
function refuse(): never {
  throw new Error("Could not confirm the private drafts in this folder.");
}

async function inspect(path: string, small: boolean) {
  const meta = await lstat(path, { bigint: true });
  if (!meta.isFile() || meta.nlink !== 1n || meta.ino === 0n || (small && meta.size > 1048576n))
    return refuse();
  const handle = await open(path, "r");
  try {
    const before = await handle.stat({ bigint: true });
    if (before.ino !== meta.ino || before.dev !== meta.dev || before.ctimeNs !== meta.ctimeNs)
      return refuse();
    const body = small ? await handle.readFile() : null;
    const digest = createHash("sha256");
    if (body) digest.update(body);
    else
      for await (const chunk of handle.createReadStream({ autoClose: false })) digest.update(chunk);
    const after = await handle.stat({ bigint: true });
    if (after.ctimeNs !== before.ctimeNs || after.size !== before.size) return refuse();
    return {
      body,
      digest: digest.digest("hex"),
      identity: [meta.dev, meta.ino, meta.ctimeNs].join(":"),
      size: Number(meta.size),
    };
  } finally {
    await handle.close();
  }
}

type CheckOriginals = (root: string, versions: readonly string[]) => Promise<void>;

// Node's stat does not expose the full Windows volume serial or the DACL.
// Have the same native reader as Save As independently verify every original.
export function checkDraftOriginals(binary: () => string): CheckOriginals {
  return async (root, versions) => {
    const { stdout } = await promisify(execFile)(binary(), ["--verify-private-drafts", root], {
      windowsHide: true,
      encoding: "utf8",
    }).catch(refuse);
    if (stdout.trim() !== hash(Buffer.from(versions.join("\n")))) return refuse();
  };
}

// The engine may be closed or its index unreadable. This check can only
// veto removal or rebuild. It can never grant access to a draft.
export async function draftSnapshot(
  root: string,
  checkOriginals: CheckOriginals,
  workspaceId?: string,
  ownerDirectory?: string,
) {
  const physical = await folderIdentity(root);
  if (!physical) return refuse();
  const state = [folderIdentityKey(physical)];
  const versions: string[] = [];
  const enrollments = new Map<string, Set<string>>();
  const snapshot = () => ({
    versions: versions.sort(),
    fingerprint: hash(Buffer.from(JSON.stringify(state.sort()))),
  });
  let dir = root;
  for (const part of [".dohc", "engine", "private-pull"]) {
    dir = join(dir, part);
    try {
      const meta = await lstat(dir, { bigint: true });
      if (!meta.isDirectory() || meta.isSymbolicLink()) return refuse();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return snapshot();
      throw error;
    }
  }
  const names = new Set(await readdir(dir));
  if (!names.size) return snapshot();
  const binding = await inspect(join(root, ".dohc", "engine", "ROOT_BINDING"), true);
  if (!binding.body || !hex(64).safeParse(binding.body.toString("utf8")).success) return refuse();
  state.push(binding.digest);
  for (const name of [...names].filter((n) => n.endsWith(".draft") || n.endsWith(".intent"))) {
    const witness = await inspect(join(dir, name), true);
    const w = record.parse(JSON.parse(witness.body!.toString("utf8")));
    const job = "pull-original_" + w.stamp + "_" + w.nonce;
    if (
      w.binding !== binding.digest ||
      (workspaceId && w.workspace !== workspaceId) ||
      (name !== w.nonce + ".draft" && name !== w.nonce + ".intent") ||
      (names.has(w.nonce + ".draft") && names.has(w.nonce + ".intent")) ||
      w.staged !== Buffer.from(job).toString("hex") + ".0"
    )
      return refuse();
    names.delete(name);
    const phases = new Set<string>();
    for (const phase of [
      "placing",
      "returning",
      "returned",
      "kept",
      "settling",
      "settled",
      "discarding",
      "discarded",
    ]) {
      const marker = w.nonce + "." + phase;
      if (!names.delete(marker)) continue;
      if ((await inspect(join(dir, marker), true)).body?.toString("utf8") !== witness.digest)
        return refuse();
      phases.add(phase);
    }
    state.push(witness.digest + ":" + [...phases].join(","));
    if (name.endsWith(".intent")) {
      if (phases.size || names.has(w.staged)) return refuse();
      state.push(name);
      continue;
    }
    const done = ["returned", "settled", "discarded"].filter((p) => phases.has(p));
    if (done.length === 1 && !names.has(w.staged)) continue;
    // An interrupted delete with a durable intent and no remaining
    // original can finish after a rebuild, even if the old DB won't open.
    if (!done.length && !names.has(w.staged) && phases.has("discarding") !== phases.has("settling"))
      continue;
    if (done.length || !names.delete(w.staged) || (phases.has("discarding") && !phases.has("kept")))
      return refuse();
    const file = await inspect(join(dir, w.staged), false);
    if (file.size !== w.size || file.digest !== w.sha256) return refuse();
    if (ownerDirectory) {
      let stamps = enrollments.get(w.workspace);
      if (!stamps) {
        stamps = await enrolledDraftStamps(
          ownerDirectory,
          w.workspace,
          folderIdentityKey(physical),
          binding.digest,
        );
        enrollments.set(w.workspace, stamps);
      }
      if (!stamps.has(w.stamp)) return refuse();
    }
    state.push(file.identity);
    versions.push(w.nonce + "." + witness.digest);
  }
  // After the index is settled only a digest of the outcome remains.
  for (const name of names) {
    // An interrupted, unpublished engine record has no effect.
    if (/^\.dohc-record-[0-9a-f]{16}\.tmp$/.test(name)) continue;
    if (!/^[0-9a-f]{32}\.(?:returned|settled|discarded)$/.test(name)) return refuse();
    state.push(name);
  }
  if (versions.length) await checkOriginals(root, versions.sort());
  return snapshot();
}

export function createPrivateDraftReview<Window extends object>(options: {
  actions: ReturnType<typeof createPrivateDraftActions<Window>> | undefined;
  checkOriginals: CheckOriginals;
  directory(): string;
  window(): Window | null;
  generation(): number;
  current(target: PrivateDraftTarget): boolean;
  connected(target: PrivateDraftTarget): boolean;
}) {
  const { actions } = options;
  const checks = new WeakMap<
    PrivateDraftTarget,
    { fingerprint: string; generation: number; drafts: PrivateDraft[] }
  >();
  const tokens = new WeakMap<PrivateDraft, { window: Window; token: string; generation: number }>();
  const empty = { status: "verified", drafts: [] } as const;
  const unverified = { status: "unverified" } as const;
  return {
    async list(
      target: PrivateDraftTarget,
      phase: PrivateDraftPhase,
    ): Promise<PrivateDraftInventory> {
      if (!actions) return empty;
      const { workspaceId, rootPath } = target;
      if (phase === "missing")
        return (await mayHaveDraftOwner(options.directory(), workspaceId)) ? unverified : empty;
      const generation = options.generation();
      if (phase === "closed") {
        const disk = await draftSnapshot(
          rootPath,
          options.checkOriginals,
          workspaceId,
          options.directory(),
        );
        const prior = checks.get(target);
        return prior &&
          prior.fingerprint === disk.fingerprint &&
          prior.generation === options.generation()
          ? { status: "verified", drafts: prior.drafts }
          : unverified;
      }
      if (!options.current(target)) return unverified;
      const drafts: PrivateDraft[] = [];
      // Let the engine finish interrupted journal cleanup before comparing
      // the files. A missing directory cannot disprove an outstanding row.
      const enrolled =
        options.connected(target) || (await mayHaveDraftOwner(options.directory(), workspaceId));
      const window = options.window();
      const found = enrolled && window ? await actions.inventory(window, workspaceId) : null;
      const disk = await draftSnapshot(
        rootPath,
        options.checkOriginals,
        workspaceId,
        options.directory(),
      );
      if (enrolled && !window && !disk.versions.length) {
        if ((await actions.recheck(workspaceId)).blocked) return unverified;
      } else if (enrolled || disk.versions.length) {
        if (!window || !found) return unverified;
        if (
          found.blocked ||
          JSON.stringify(found.drafts.map((d) => d.versionId).sort()) !==
            JSON.stringify(disk.versions)
        )
          return unverified;
        for (const { id, versionId, ...details } of found.drafts) {
          const draft = { ...details, id: versionId };
          tokens.set(draft, { window, token: id, generation });
          drafts.push(draft);
        }
      }
      if (!options.current(target) || generation !== options.generation()) return unverified;
      checks.set(target, { generation, fingerprint: disk.fingerprint, drafts });
      return { status: "verified", drafts };
    },
    async act(target: PrivateDraftTarget, draft: PrivateDraft, action: PrivateDraftAction) {
      const grant = tokens.get(draft);
      if (
        !actions ||
        !grant ||
        grant.generation !== options.generation() ||
        !options.current(target)
      )
        return { status: "changed" as const };
      return actions.act(grant.window, target.workspaceId, grant.token, action);
    },
    async surviveRebuild(root: string) {
      return actions
        ? (await draftSnapshot(root, options.checkOriginals, undefined, options.directory()))
            .fingerprint
        : (true as const);
    },
  };
}
