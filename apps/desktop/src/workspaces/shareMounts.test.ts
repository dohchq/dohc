import { assertMountableSelector } from "./shareMounts";
import { ShareMountStatusRow } from "../ipc/bridgeContract";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, rm, symlink, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createShareViewDaemonHarness,
  type ShareViewDaemonHarness,
} from "../testing/shareViewLoopbackTransport";
import {
  allocateShareMountLabel,
  shareMountResultRow,
  mountRootFor,
  mountStoreWorkspaceIdFor,
  refuseMoveAcrossShareMount,
  resolveShareMountPath,
  validMountLabel,
} from "./shareMounts";
import {
  createShareMountDirectoryThroughOwnerForTest,
  refreshShareMountThroughOwnerForTest,
  removeShareMountFolderThroughOwnerForTest,
} from "../testing/shareViewFilesMountHarness";
import type { CaptureVersionedTextStore } from "./workspaceEngineCaptureLiveStore";

// These tests drive the pull with the selector a mount record pins. No paths
// selects the whole tracked workspace only with a version — no paths and no
// version selects nothing at all, which the engine refuses.
const PINNED_SELECTOR = {
  paths: [],
  versionId: "shared-version",
  access: "view",
} as const;
import { SHARED_WITH_ME_FOLDER } from "./createWorkspaceFolder";
import { createTestScratch } from "./testTemp";
import { readLocalStateFrom } from "./workspaceLocalState";

const SHARE_ID = "share-1";
const HOST_WORKSPACE = "host-workspace-1";
const TOKEN = "test:recipient";

let roots: string[] = [];
let harnesses: ShareViewDaemonHarness[] = [];

beforeEach(() => {
  roots = [];
  harnesses = [];
});

afterEach(async () => {
  await Promise.all(harnesses.map((harness) => harness.closeAll()));
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

async function tempHostRoot(): Promise<string> {
  const root = await createTestScratch("dohc-share-mounts-");
  roots.push(root);
  return root;
}

function daemonHarness(relay: FakeShareRelay): ShareViewDaemonHarness {
  const harness = createShareViewDaemonHarness(relay.connection());
  harnesses.push(harness);
  // Writers of `.dohc/local` ask the engine's open, as the desktop's do.
  readLocalStateFrom(harness.sessions);
  return harness;
}

// Production `mountShare` creates the mount folder before the first refresh.
// The legacy fixture got that for free — opening a SQLite store created its
// parent directories — while a daemon `workspace.open` needs the directory to
// already be a real one.
async function ensureMountFolder(hostRoot: string, label: string): Promise<void> {
  if (existsSync(mountRootFor(hostRoot, label))) return;
  await createShareMountDirectoryThroughOwnerForTest(hostRoot, label);
}

// One mount refresh over the production daemon path: EngineRelayClient's
// share.view.pull for the pull, createCaptureLiveStores for the mount's nested
// store. Binding the relay route before the refresh is what production does
// too (see engineRelayClient.test.ts), and it is what makes `workspace.open`
// carry the mount's relay configuration and captureMode.
async function refreshShareMount(
  harness: ShareViewDaemonHarness,
  input: {
    hostRoot: string;
    mount: { shareId: string; label: string };
    pinnedSelector?: unknown;
    openStore?: (workspace: { workspaceId: string; rootPath: string }) => CaptureVersionedTextStore;
  },
) {
  await ensureMountFolder(input.hostRoot, input.mount.label);
  const target = {
    workspaceId: mountStoreWorkspaceIdFor(HOST_WORKSPACE, input.mount.shareId),
    rootPath: mountRootFor(input.hostRoot, input.mount.label),
    shareMount: true as const,
  };
  const pull = harness.pullFor(target);
  return await refreshShareMountThroughOwnerForTest({
    hostWorkspaceId: HOST_WORKSPACE,
    hostRoot: input.hostRoot,
    mount: input.mount,
    relay: harness.relay,
    pull,
    pinnedSelector: input.pinnedSelector ?? PINNED_SELECTOR,
    recordRefusals: async () => undefined,
    openStore: input.openStore ?? harness.openStore,
  });
}

function sha256(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

class FakeShareRelay {
  ops: Array<Record<string, unknown>> = [];
  blobs = new Map<string, Buffer>();
  ended = false;
  private nextSeq = 1;

  addWrite(path: string, content: string): void {
    const relaySeq = this.nextSeq++;
    this.blobs.set(sha256(content), Buffer.from(content, "utf8"));
    this.ops.push({
      relaySeq,
      originId: "origin-granter",
      originSeq: relaySeq,
      opKind: "moment.append",
      payload: {
        momentId: `moment-${relaySeq}`,
        versionId: "main",
        objectId: `object-${path}`,
        path,
        recordedAtMs: 1000 + relaySeq,
        operation: "write",
        payloadBeforeBlobSha256: null,
        payloadBeforePath: null,
        payloadAfterBlobSha256: sha256(content),
        payloadAfterPath: path,
        metadata: { origin: "local-file" },
        beforePresent: "null",
      },
      recordedAtMs: 1000 + relaySeq,
    });
  }

  addDelete(path: string): void {
    const relaySeq = this.nextSeq++;
    this.ops.push({
      relaySeq,
      originId: "origin-granter",
      originSeq: relaySeq,
      opKind: "moment.append",
      payload: {
        momentId: `moment-${relaySeq}`,
        versionId: "main",
        objectId: `object-${path}`,
        path,
        recordedAtMs: 1000 + relaySeq,
        operation: "delete",
        payloadBeforeBlobSha256: null,
        payloadBeforePath: null,
        payloadAfterBlobSha256: sha256(""),
        payloadAfterPath: path,
        metadata: { origin: "local-file" },
        beforePresent: "present",
      },
      recordedAtMs: 1000 + relaySeq,
    });
  }

  fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const href = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
    const parsed = new URL(href);
    const auth = new Headers(init?.headers).get("authorization");
    if (auth !== `Bearer ${TOKEN}`) {
      return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
    }
    const notFound = () =>
      Response.json({ ok: false, error: "not found", code: "not_found" }, { status: 404 });
    if (this.ended) return notFound();
    const parts = parsed.pathname.split("/").filter(Boolean);
    if (parts[0] !== "sync" || parts[1] !== "shares" || parts[2] !== SHARE_ID) return notFound();
    if (parts.length === 4 && parts[3] === "log") {
      const since = Number(parsed.searchParams.get("since") ?? 0);
      const rows = this.ops.filter((op) => Number(op.relaySeq) > since);
      const last = rows[rows.length - 1];
      return Response.json({
        ok: true,
        ops: rows,
        nextCursor: Number(last?.relaySeq ?? since),
        hasMore: false,
      });
    }
    if (parts.length === 5 && parts[3] === "blobs") {
      const blob = this.blobs.get(parts[4]!);
      if (!blob) return notFound();
      return new Response(new Uint8Array(blob), { status: 200 });
    }
    return notFound();
  };

  connection() {
    return { baseUrl: "http://relay.test", token: TOKEN, fetch: this.fetch };
  }
}

describe("mount labels", () => {
  it("derives a safe label from the granter email and deduplicates", () => {
    const allocate = (granterEmail: string | null, onDiskNames: readonly string[] = []) =>
      allocateShareMountLabel({
        storedMounts: [],
        onDiskNames,
        granterEmail,
      });
    expect(allocate("alex@example.com")).toBe("alex");
    expect(allocate("alex@example.com", ["alex"])).toBe("alex (2)");
    expect(allocate("alex@example.com", ["alex", "alex (2)"])).toBe("alex (3)");
    expect(allocate("Wild! Chars?@x.com")).toBe("wild-chars");
    expect(allocate(null)).toBe("share");
    expect(allocate("...@x.com")).toBe("share");
    // A secret-shaped local part must not become a label the read
    // classifier would suppress (prod.env -> secret).
    expect(allocate("prod.env@example.com")).toBe("prod-env");
    expect(allocate(".env@example.com")).toBe("env");
    expect(
      allocateShareMountLabel({
        storedMounts: [],
        onDiskNames: ["launch-team"],
        granterEmail: "alex@example.com",
        labelHint: "Launch Team",
      }),
    ).toBe("launch-team (2)");
    expect(
      allocateShareMountLabel({
        storedMounts: [],
        onDiskNames: [],
        granterEmail: "alex@example.com",
        labelHint: "platform@eu",
      }),
    ).toBe("platform-eu");
  });

  it("refuses traversal, separators, reserved and secret-shaped labels", () => {
    for (const label of [
      "",
      "..",
      "a/b",
      "a\\b",
      ".dohc",
      "x".repeat(65),
      ". .",
      ".env",
      "prod.env",
    ]) {
      expect(validMountLabel(label)).toBe(false);
    }
    expect(validMountLabel("alex (2)")).toBe(true);
    expect(validMountLabel("prod-env")).toBe(true);
  });

  it("routes a symlinked spelling to the mount that owns its real path", async () => {
    const host = await tempHostRoot();
    await createShareMountDirectoryThroughOwnerForTest(host, "alex");
    await mkdir(join(mountRootFor(host, "alex"), "docs"), { recursive: true });
    await symlink(mountRootFor(host, "alex"), join(host, "inbox"), "dir");
    const mount = { shareId: SHARE_ID, label: "alex" };

    await expect(
      resolveShareMountPath(host, "shared-with-me/alex", [mount], true),
    ).resolves.toEqual({ mount, path: "" });
    await expect(resolveShareMountPath(host, "inbox", [mount], true)).resolves.toEqual({
      mount,
      path: "",
    });
    await expect(
      resolveShareMountPath(host, "inbox/docs/brief.md", [mount], true),
    ).resolves.toEqual({ mount, path: "docs/brief.md" });
    await expect(
      resolveShareMountPath(host, "notes/ordinary.md", [mount], true),
    ).resolves.toBeNull();
  });

  it("refuses a move when either resolved endpoint belongs to a mount", async () => {
    const host = await tempHostRoot();
    await createShareMountDirectoryThroughOwnerForTest(host, "alex");
    await mkdir(join(mountRootFor(host, "alex"), "docs"), { recursive: true });
    await symlink(mountRootFor(host, "alex"), join(host, "inbox"), "dir");
    const mounts = [{ shareId: SHARE_ID, label: "alex" }];

    await expect(
      refuseMoveAcrossShareMount(host, "notes/local.md", "inbox/docs/local.md", mounts, true),
    ).rejects.toThrow(/mounted share is read-only/i);
    await expect(
      refuseMoveAcrossShareMount(host, "inbox/docs/shared.md", "notes/shared.md", mounts, true),
    ).rejects.toThrow(/mounted share is read-only/i);
    await expect(
      refuseMoveAcrossShareMount(host, "notes/a.md", "notes/b.md", mounts, true),
    ).resolves.toBeUndefined();
  });
});

describe("refreshShareMount", () => {
  it("materializes shared files under shared-with-me/<label>/ and reports statuses", async () => {
    const host = await tempHostRoot();
    const relay = new FakeShareRelay();
    const harness = daemonHarness(relay);
    relay.addWrite("docs/brief.md", "the brief");
    relay.addWrite("docs/deep/notes.md", "deep notes");

    const first = await refreshShareMount(harness, {
      hostRoot: host,
      mount: { shareId: SHARE_ID, label: "alex" },
    });
    expect(first.status).toBe("updated");
    expect(first.changedPaths).toBe(2);
    const mountRoot = join(host, SHARED_WITH_ME_FOLDER, "alex");
    expect(await readFile(join(mountRoot, "docs/brief.md"), "utf8")).toBe("the brief");
    expect(await readFile(join(mountRoot, "docs/deep/notes.md"), "utf8")).toBe("deep notes");
    expect(harness.transport.requests).toContainEqual(
      expect.objectContaining({
        method: "workspace.open",
        params: expect.objectContaining({
          workspaceId: mountStoreWorkspaceIdFor(HOST_WORKSPACE, SHARE_ID),
          rootDir: mountRoot,
        }),
      }),
    );

    const second = await refreshShareMount(harness, {
      hostRoot: host,
      mount: { shareId: SHARE_ID, label: "alex" },
    });
    expect(second).toEqual({
      status: "unchanged",
      changedPaths: 0,
      excludedPaths: [],
      unjournalablePaths: [],
      refusedOps: 0,
      refusedDetail: null,
    });

    relay.addWrite("docs/brief.md", "the brief v2");
    const third = await refreshShareMount(harness, {
      hostRoot: host,
      mount: { shareId: SHARE_ID, label: "alex" },
    });
    expect(third.status).toBe("updated");
    expect(await readFile(join(mountRoot, "docs/brief.md"), "utf8")).toBe("the brief v2");
  });

  it("reports ended on revocation and leaves the files untouched", async () => {
    const host = await tempHostRoot();
    const relay = new FakeShareRelay();
    const harness = daemonHarness(relay);
    relay.addWrite("plan.md", "keep me");
    await refreshShareMount(harness, {
      hostRoot: host,
      mount: { shareId: SHARE_ID, label: "alex" },
    });

    relay.ended = true;
    const outcome = await refreshShareMount(harness, {
      hostRoot: host,
      mount: { shareId: SHARE_ID, label: "alex" },
    });
    expect(outcome).toEqual({
      status: "ended",
      changedPaths: 0,
      excludedPaths: [],
      unjournalablePaths: [],
      refusedOps: 0,
      refusedDetail: null,
    });
    expect(await readFile(join(host, SHARED_WITH_ME_FOLDER, "alex", "plan.md"), "utf8")).toBe(
      "keep me",
    );
  });

  it("refuses a symlinked shared-with-me or label directory (real-path guard)", async () => {
    const elsewhere = await tempHostRoot();
    const relay = new FakeShareRelay();
    const harness = daemonHarness(relay);
    relay.addWrite("docs/brief.md", "the brief");

    // Symlinked container: shared-with-me itself points outside.
    const hostA = await tempHostRoot();
    await symlink(elsewhere, join(hostA, SHARED_WITH_ME_FOLDER), "dir");
    await expect(
      refreshShareMount(harness, {
        hostRoot: hostA,
        mount: { shareId: SHARE_ID, label: "alex" },
      }),
    ).rejects.toThrow(/not a real directory/);
    expect(existsSync(join(elsewhere, "alex"))).toBe(false);

    const hostB = await tempHostRoot();
    await mkdir(join(hostB, SHARED_WITH_ME_FOLDER), { recursive: true });
    await symlink(elsewhere, join(hostB, SHARED_WITH_ME_FOLDER, "alex"), "dir");
    await expect(
      refreshShareMount(harness, {
        hostRoot: hostB,
        mount: { shareId: SHARE_ID, label: "alex" },
      }),
    ).rejects.toThrow(/not a real directory/);
    expect(existsSync(join(elsewhere, "docs"))).toBe(false);
    expect(harness.transport.requests).toEqual([]);
  });

  it("never follows a symlink planted inside the mount (directory or file)", async () => {
    const host = await tempHostRoot();
    const elsewhere = await tempHostRoot();
    const relay = new FakeShareRelay();
    const harness = daemonHarness(relay);
    relay.addWrite("docs/brief.md", "v1");
    await refreshShareMount(harness, {
      hostRoot: host,
      mount: { shareId: SHARE_ID, label: "alex" },
    });
    const mountRoot = join(host, SHARED_WITH_ME_FOLDER, "alex");

    await writeFile(join(elsewhere, "victim.md"), "untouched");
    await rm(join(mountRoot, "docs/brief.md"));
    await symlink(join(elsewhere, "victim.md"), join(mountRoot, "docs/brief.md"), "file");
    relay.addWrite("docs/brief.md", "v2");
    await refreshShareMount(harness, {
      hostRoot: host,
      mount: { shareId: SHARE_ID, label: "alex" },
    });
    expect(await readFile(join(elsewhere, "victim.md"), "utf8")).toBe("untouched");
    expect(await readFile(join(mountRoot, "docs/brief.md"), "utf8")).toBe("v2");

    await rm(join(mountRoot, "docs"), { recursive: true, force: true });
    await symlink(elsewhere, join(mountRoot, "docs"), "dir");
    relay.addWrite("docs/brief.md", "v3");
    const healed = await refreshShareMount(harness, {
      hostRoot: host,
      mount: { shareId: SHARE_ID, label: "alex" },
    });
    expect(healed.status).toBe("updated");
    expect(await readFile(join(mountRoot, "docs/brief.md"), "utf8")).toBe("v3");
    expect(existsSync(join(elsewhere, "brief.md"))).toBe(false);
    expect(await readFile(join(elsewhere, "victim.md"), "utf8")).toBe("untouched");
  });

  it("repairs local tampering on refresh even when the relay has nothing new", async () => {
    const host = await tempHostRoot();
    const relay = new FakeShareRelay();
    const harness = daemonHarness(relay);
    relay.addWrite("docs/brief.md", "authoritative");
    await refreshShareMount(harness, {
      hostRoot: host,
      mount: { shareId: SHARE_ID, label: "alex" },
    });
    const mounted = join(host, SHARED_WITH_ME_FOLDER, "alex", "docs/brief.md");
    const target = {
      workspaceId: mountStoreWorkspaceIdFor(HOST_WORKSPACE, SHARE_ID),
      rootPath: mountRootFor(host, "alex"),
      shareMount: true as const,
    };
    const storeBefore = harness.openStore(target);
    const momentIdsBefore = (
      await storeBefore.listMoments({ workspaceId: target.workspaceId, limit: 100 })
    ).moments.map((moment) => moment.id);
    expect(momentIdsBefore.length).toBeGreaterThan(0);
    await storeBefore.close();

    await writeFile(mounted, "defaced");
    const repaired = await refreshShareMount(harness, {
      hostRoot: host,
      mount: { shareId: SHARE_ID, label: "alex" },
    });
    expect(repaired.status).toBe("updated");
    expect(repaired.changedPaths).toBe(1);
    expect(await readFile(mounted, "utf8")).toBe("authoritative");
    const storeAfter = harness.openStore(target);
    expect(
      (await storeAfter.listMoments({ workspaceId: target.workspaceId, limit: 100 })).moments.map(
        (moment) => moment.id,
      ),
    ).toEqual(momentIdsBefore);
    await storeAfter.close();

    const storeBeforeDelete = harness.openStore(target);
    const momentIdsBeforeDelete = (
      await storeBeforeDelete.listMoments({
        workspaceId: target.workspaceId,
        limit: 100,
      })
    ).moments.map((moment) => moment.id);
    expect(momentIdsBeforeDelete.length).toBeGreaterThan(0);
    await storeBeforeDelete.close();
    await rm(mounted);
    const restored = await refreshShareMount(harness, {
      hostRoot: host,
      mount: { shareId: SHARE_ID, label: "alex" },
    });
    expect(restored.status).toBe("updated");
    expect(restored.changedPaths).toBe(1);
    expect(await readFile(mounted, "utf8")).toBe("authoritative");
    const storeAfterDelete = harness.openStore(target);
    expect(
      (
        await storeAfterDelete.listMoments({
          workspaceId: target.workspaceId,
          limit: 100,
        })
      ).moments.map((moment) => moment.id),
    ).toEqual(momentIdsBeforeDelete);
    await storeAfterDelete.close();

    const quiet = await refreshShareMount(harness, {
      hostRoot: host,
      mount: { shareId: SHARE_ID, label: "alex" },
    });
    expect(quiet).toEqual({
      status: "unchanged",
      changedPaths: 0,
      excludedPaths: [],
      unjournalablePaths: [],
      refusedOps: 0,
      refusedDetail: null,
    });
  });

  it("routes DELETE ops through the same real-parent containment", async () => {
    const host = await tempHostRoot();
    const elsewhere = await tempHostRoot();
    const relay = new FakeShareRelay();
    const harness = daemonHarness(relay);
    relay.addWrite("docs/brief.md", "v1");
    await refreshShareMount(harness, {
      hostRoot: host,
      mount: { shareId: SHARE_ID, label: "alex" },
    });
    const mountRoot = join(host, SHARED_WITH_ME_FOLDER, "alex");

    await writeFile(join(elsewhere, "brief.md"), "victim");
    await rm(join(mountRoot, "docs"), { recursive: true, force: true });
    await symlink(elsewhere, join(mountRoot, "docs"), "dir");
    relay.addDelete("docs/brief.md");
    const outcome = await refreshShareMount(harness, {
      hostRoot: host,
      mount: { shareId: SHARE_ID, label: "alex" },
    });
    expect(outcome.status).toBe("updated");
    expect(existsSync(join(mountRoot, "docs/brief.md"))).toBe(false);
    expect(await readFile(join(elsewhere, "brief.md"), "utf8")).toBe("victim");
  });
  it("refuses to mount a membership", () => {
    expect(() =>
      assertMountableSelector({
        paths: [],
        versionId: null,
        access: "comment",
        wholeWorkspace: true,
      }),
    ).toThrow("Open it as its own workspace");
  });
});

describe("owner-mediated mount removal", () => {
  it("leaves the folder present when the container is a symlink", async () => {
    const host = await tempHostRoot();
    const elsewhere = await tempHostRoot();
    await mkdir(join(elsewhere, "alex"));
    await writeFile(join(elsewhere, "alex", "victim.md"), "untouched");
    await symlink(elsewhere, join(host, SHARED_WITH_ME_FOLDER), "dir");

    await expect(removeShareMountFolderThroughOwnerForTest(host, "alex")).resolves.toMatchObject({
      folderLeft: true,
      error: expect.any(Error),
    });
    expect(await readFile(join(elsewhere, "alex", "victim.md"), "utf8")).toBe("untouched");
  });
});

// Identity damage is contained per row, like grant damage. One record with a
// 65-character label must not cost every row: the pulls have already run, and
// the user would be told the refresh failed while the healthy mounts had in
// fact refreshed.
describe("share mount result rows", () => {
  // The bounds are the schema's, so the guard is checked against the schema
  // rather than against numbers copied out of it.
  it("returns only rows the wire schema accepts, for every identity shape", () => {
    for (const identity of [
      { shareId: "s-1", label: "alex" },
      { shareId: "s-1", label: "x".repeat(64) },
      { shareId: "s-1", label: "x".repeat(65) },
      { shareId: "s".repeat(200), label: "alex" },
      { shareId: "s".repeat(201), label: "alex" },
      { shareId: "", label: "alex" },
      { shareId: null, label: "alex" },
      { shareId: "s-1", label: 7 },
      { shareId: "s-1", label: undefined },
    ]) {
      const row = shareMountResultRow({
        ...identity,
        status: "unchanged",
        changedPaths: 0,
      });
      const schemaAccepts = ShareMountStatusRow.safeParse({
        ...identity,
        status: "unchanged",
        changedPaths: 0,
      }).success;
      expect(
        row !== null,
        `builder and schema disagree for ${JSON.stringify(identity).slice(0, 40)}`,
      ).toBe(schemaAccepts);
    }
  });
});
