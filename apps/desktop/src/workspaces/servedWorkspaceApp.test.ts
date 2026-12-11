import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { loadServedWorkspaceApp } from "./servedWorkspaceApp";

const sha = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const publicationId = sha("pub");
const bundle = new TextEncoder().encode("console.log(1);");
const base = `/sync/w/app-publications/${publicationId}`;

const ana = (opens: boolean) => ({ memberId: "ana", name: "Ana", opens, collections: [] });
const readiness = (state: "ready" | "unbound", members: ReturnType<typeof ana>[] = []) => ({
  kind: "readiness",
  publicationId,
  authorityRevision: 2,
  appRoot: "apps/books",
  sourceRevision: sha("src"),
  state: "active",
  collections: [{ datasetId: "b9000000-0000-4000-8000-000000000001", name: "Books", state }],
  members,
});

const candidate = {
  versionId: "main",
  appRoot: "apps/books",
  entryPath: "apps/books/index.html",
  packageMap: {},
  sourceRevision: sha("src"),
  sourceDigest: sha("src-d"),
  dependencyLockDigest: sha("dep-d"),
  bundleDigest: sha("bun-d"),
  buildDigest: sha("bld-d"),
  compilerIdentity: { recipe: "dohc-closed-app-v6", version: "0.28.1", binarySha256: sha("bin") },
  inputs: [{ path: "apps/books/index.html", sha256: sha("e"), byteLength: 10 }],
  dependencies: ["apps/books/index.html"],
  files: [
    {
      path: "bundle.js",
      sha256: sha(bundle),
      byteLength: bundle.byteLength,
      contentType: "text/javascript; charset=utf-8",
    },
  ],
  capabilities: [],
};

const row = {
  publicationId,
  active: true,
  authorityRevision: 2,
  owner: { workspaceId: "w", ownerUserId: "owner", shareId: "members" },
  candidate,
};

const load = (json: Record<string, unknown>, bytes: Uint8Array, memberId?: string) => {
  const asked: string[] = [];
  return {
    asked,
    result: loadServedWorkspaceApp({
      workspaceId: "w",
      ownerUserId: "owner",
      publicationId,
      memberId,
      relayJson: async (path) => {
        asked.push(path);
        if (!(path in json)) throw new Error(`unexpected ${path}`);
        return json[path];
      },
      relayBytes: async (path) => {
        asked.push(path);
        return bytes;
      },
    }),
  };
};

describe("loadServedWorkspaceApp", () => {
  it("stops at readiness while members cannot open the app", async () => {
    const { asked, result } = load({ [`${base}/readiness`]: readiness("unbound") }, bundle);
    expect(await result).toEqual({ readiness: expect.objectContaining({ state: "active" }) });
    expect(asked).toEqual([`${base}/readiness`]);
    const shut = load(
      { [`${base}/readiness?memberId=ana`]: readiness("ready", [ana(false)]) },
      bundle,
      "ana",
    );
    expect((await shut.result).served).toBeUndefined();
    expect(shut.asked).toEqual([`${base}/readiness?memberId=ana`]);
  });

  it("downloads the bundle members load and checks it against the manifest", async () => {
    const json = {
      [`${base}/readiness?memberId=ana`]: readiness("ready", [ana(true)]),
      [base]: row,
    };
    const { asked, result } = load(json, bundle, "ana");
    const loaded = await result;
    expect(loaded.served?.authorityRevision).toBe(2);
    expect(loaded.served?.files.map((file) => file.bytes)).toEqual([bundle]);
    expect(asked.at(-1)).toBe(`${base}/backend/blobs/${sha(bundle)}?authorityRevision=2`);

    await expect(
      load(json, new TextEncoder().encode("console.log(2);"), "ana").result,
    ).rejects.toThrow("does not match its manifest");
    await expect(
      load({ ...json, [base]: { ...row, authorityRevision: 3 } }, bundle, "ana").result,
    ).rejects.toThrow("changed while dohc checked it");
  });
});
