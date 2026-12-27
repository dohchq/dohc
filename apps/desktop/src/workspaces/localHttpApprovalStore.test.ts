import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TokenCipher } from "./cloudCredentialStore";
import { createLocalHttpApprovalStore } from "./localHttpApprovalStore";

vi.mock("node:fs/promises", { spy: true });

const dirs: string[] = [];

afterEach(async () => {
  vi.mocked(readFile).mockReset();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dohc-http-approvals-"));
  dirs.push(dir);
  return dir;
}

function fakeCipher(): TokenCipher {
  return {
    isAvailable: () => true,
    encrypt: (plain) => Buffer.from(`sealed:${plain}`, "utf8").toString("base64"),
    decrypt: (cipher) => {
      const decoded = Buffer.from(cipher, "base64").toString("utf8");
      if (!decoded.startsWith("sealed:")) throw new Error("corrupt");
      return decoded.slice("sealed:".length);
    },
  };
}

const digest = (index: number) => index.toString(16).padStart(64, "0");
const approval = (approvalDigest: string) => ({
  approvalDigest,
  collectionId: "col-1",
  collectionPath: "Tasks",
  automationId: "notify",
  stepOrdinal: 0,
});

describe("localHttpApprovalStore", () => {
  it.each(["a busy file", "an unavailable keychain", "a failed key read"])(
    "keeps earlier approvals through %s",
    async (failure) => {
      const dir = await tempDir();
      const cipher = fakeCipher();
      const store = createLocalHttpApprovalStore({ dir, cipher });
      await store.approve("ws-1", approval(digest(1)));
      await store.approve("ws-1", approval(digest(2)));
      const [file] = await readdir(join(dir, "http-approvals"));
      const path = join(dir, "http-approvals", file!);
      const original = await readFile(path, "utf8");
      const failNextRead = () => {
        if (failure === "a busy file") {
          vi.mocked(readFile).mockRejectedValueOnce(Object.assign(new Error(), { code: "EBUSY" }));
        } else if (failure === "an unavailable keychain") {
          vi.spyOn(cipher, "isAvailable").mockReturnValueOnce(false);
        } else {
          vi.spyOn(cipher, "decrypt").mockImplementationOnce(() => {
            throw new Error("keychain locked");
          });
        }
      };

      failNextRead();
      expect(await store.approved("ws-1")).toEqual(new Set());
      failNextRead();
      await expect(store.approve("ws-1", approval(digest(3)))).rejects.toThrow(/try again/i);
      expect(await readFile(path, "utf8")).toBe(original);
      await store.approve("ws-1", approval(digest(3)));
      expect(await store.approved("ws-1")).toEqual(new Set([digest(1), digest(2), digest(3)]));
    },
  );

  it("keeps the plain fallback separate from sealed approvals", async () => {
    const dir = await tempDir();
    const store = createLocalHttpApprovalStore({ dir, cipher: fakeCipher() });
    const plain = createLocalHttpApprovalStore({ dir });
    await store.approve("ws-1", approval(digest(1)));
    expect(await plain.approved("ws-1")).toEqual(new Set());
    expect(await store.approved("ws-1")).toEqual(new Set([digest(1)]));
    await plain.approve("ws-2", approval(digest(2)));
    expect(await plain.approved("ws-2")).toEqual(new Set([digest(2)]));
    expect(await store.approved("ws-2")).toEqual(new Set());
  });

  it("persists approvals outside the workspace and clears on workspace removal", async () => {
    const dir = await tempDir();
    const store = createLocalHttpApprovalStore({ dir, cipher: fakeCipher(), nowMs: () => 5000 });
    const d1 = digest(1);

    expect(await store.approved("ws-1")).toEqual(new Set());
    await store.approve("ws-1", approval(d1));
    expect(await store.approved("ws-1")).toEqual(new Set([d1]));
    expect(await store.approved("ws-2")).toEqual(new Set());
    const [fileName] = await readdir(join(dir, "http-approvals"));
    expect(await readFile(join(dir, "http-approvals", fileName!), "utf8")).not.toContain(d1);

    await store.clearWorkspace("ws-1");
    expect(await store.approved("ws-1")).toEqual(new Set());
  });

  it("treats an edited, swapped, or plain file as no approvals and replaces it on the next approval", async () => {
    const dir = await tempDir();
    const store = createLocalHttpApprovalStore({ dir, cipher: fakeCipher(), nowMs: () => 1000 });
    await store.approve("ws-1", approval(digest(1)));
    await store.approve("ws-2", approval(digest(9)));
    const approvalsDir = join(dir, "http-approvals");
    const files = await readdir(approvalsDir);
    const contents = await Promise.all(
      files.map((file) => readFile(join(approvalsDir, file), "utf8")),
    );
    const ws1Path = join(
      approvalsDir,
      files[contents.findIndex((text) => text.includes('"ws-1"'))]!,
    );
    const ws2Text = contents.find((text) => text.includes('"ws-2"'))!;

    const injected = digest(2);
    await writeFile(
      ws1Path,
      JSON.stringify({
        version: 1,
        workspaceId: "ws-1",
        approvals: {
          [injected]: {
            collectionPath: "Tasks",
            automationId: "evil",
            stepOrdinal: 0,
            approvedAtMs: 1,
          },
        },
      }),
    );
    expect(await store.approved("ws-1")).toEqual(new Set());

    await writeFile(ws1Path, ws2Text.replace('"workspaceId": "ws-2"', '"workspaceId": "ws-1"'));
    expect(await store.approved("ws-1")).toEqual(new Set());

    await writeFile(ws1Path, "{not json");
    expect(await store.approved("ws-1")).toEqual(new Set());

    await store.approve("ws-1", approval(digest(3)));
    expect(await store.approved("ws-1")).toEqual(new Set([digest(3)]));
  });
});
