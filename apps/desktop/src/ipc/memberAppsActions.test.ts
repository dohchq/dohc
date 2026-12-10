import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AppPublicationCandidate } from "@dohc/security-contract/app-publication";
import { createMemberAppsActions, memberAppUpload, writeForkedApp } from "./memberAppsActions";

const bytes = (text: string) => new TextEncoder().encode(text);
const sha256 = (value: Uint8Array) => createHash("sha256").update(value).digest("hex");
const file = (path: string, text: string) => {
  const body = bytes(text);
  return { path, bytes: body, sha256: sha256(body), byteLength: body.byteLength };
};

const folders: string[] = [];
afterEach(async () => {
  await Promise.all(folders.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});
const personalFolder = async () => {
  const folder = await mkdtemp(join(tmpdir(), "dohc-member-apps-"));
  folders.push(folder);
  return folder;
};

describe("memberAppUpload", () => {
  it("sends the header, then each distinct file once in digest order", () => {
    const main = file("trip/main.tsx", "export {}");
    const copy = file("trip/copy.tsx", "export {}");
    const bundle = file("index.js", "console.log(1)");
    const identity = ({ bytes: _, ...entry }: ReturnType<typeof file>) => entry;
    const candidate = {
      files: [{ ...identity(bundle), contentType: "text/javascript" }],
      inputs: [identity(main), identity(copy)],
    } as unknown as AppPublicationCandidate;
    const body = memberAppUpload(
      "trip",
      candidate,
      new Map([
        [main.sha256, main.bytes],
        [bundle.sha256, bundle.bytes],
      ]),
    );
    const headerBytes = new DataView(body.buffer).getUint32(0);
    expect(JSON.parse(new TextDecoder().decode(body.subarray(4, 4 + headerBytes)))).toEqual({
      slug: "trip",
      candidate,
    });
    const expected = [main, bundle].sort((a, b) => (a.sha256 < b.sha256 ? -1 : 1));
    expect(Buffer.from(body.subarray(4 + headerBytes)).toString()).toBe(
      expected.map((entry) => Buffer.from(entry.bytes).toString()).join(""),
    );
  });

  it("refuses a file that changed after dohc captured it", () => {
    const main = file("trip/main.tsx", "export {}");
    const candidate = { files: [], inputs: [main] } as unknown as AppPublicationCandidate;
    expect(() =>
      memberAppUpload("trip", candidate, new Map([[main.sha256, bytes("changed")]])),
    ).toThrow("changed while dohc read it");
  });
});

describe("writeForkedApp", () => {
  it("refuses a file that doesn't match its digest, and writes nothing", async () => {
    const folder = await personalFolder();
    const tampered = { ...file("trip/main.tsx", "export {}"), bytes: bytes("tampered") };
    await expect(writeForkedApp(folder, "copy", [tampered])).rejects.toThrow("doesn't match");
    expect(await readdir(folder)).toEqual([]);
  });

  it("refuses a path that leaves the app's folder", async () => {
    const folder = await personalFolder();
    await expect(writeForkedApp(folder, "copy", [file("trip/../x.ts", "x")])).rejects.toThrow(
      "not a file dohc can copy",
    );
    await expect(writeForkedApp(folder, "../copy", [file("trip/x.ts", "x")])).rejects.toThrow(
      "not a folder name",
    );
    expect(await readdir(folder)).toEqual([]);
  });
});

describe("createMemberAppsActions", () => {
  const operation = {
    workspace: { workspaceId: "ws", rootPath: "/w" },
    signal: new AbortController().signal,
    assertCurrent: () => undefined,
  };
  type Capture = (paths: readonly string[]) => Promise<void>;
  const actionsAnswering = (
    answer: (path: string, init: RequestInit) => Response,
    failCapture?: Capture,
  ) => {
    const sent: Array<{ path: string; body: unknown }> = [];
    const remote = async (_workspace: unknown, options?: { allowPaused: boolean }) => {
      if (!options?.allowPaused) throw new Error("Sync this workspace before sharing.");
      return { credentials: "token", credentialGeneration: 1 };
    };
    const captured: string[][] = [];
    const actions = createMemberAppsActions({
      remoteForWorkspace: remote,
      remoteForJoinedWorkspace: () => remote(null, { allowPaused: true }),
      currentCredentialGeneration: () => 1,
      relayResponse: async (_credentials, path, init) => {
        sent.push({
          path,
          body: init.body === undefined ? undefined : JSON.parse(String(init.body)),
        });
        return answer(path, init);
      },
      serverAnswered: () => undefined,
      personalFolder: () => null,
      preparePersonalApp: async () => {
        throw new Error("unused");
      },
      withVersionLock: (_operation, work) => work(versionId),
      capture: async (_operation, paths) => {
        if (failCapture) return failCapture(paths);
        captured.push([...paths]);
      },
    });
    return { actions, sent, captured };
  };
  let versionId = "main";
  afterEach(() => {
    versionId = "main";
  });

  const shared = (files: ReturnType<typeof file>[], served = files, failCapture?: Capture) =>
    actionsAnswering((path) => {
      if (path.endsWith("/backend/summary"))
        return Response.json({
          subjectName: "trip",
          sharerName: "Ana",
          review: {
            authorityRevision: 3,
            consent: "none",
            collections: [],
            source: files.map(({ bytes: _, ...entry }) => entry),
          },
        });
      const digest = /\/blobs\/([0-9a-f]{64})/.exec(path)?.[1];
      const blob = served.find((entry) => entry.sha256 === digest);
      return blob
        ? new Response(blob.bytes, { headers: { "content-type": "application/octet-stream" } })
        : Response.json({ error: "missing" }, { status: 404 });
    }, failCapture);
  const publicationId = "a".repeat(64);
  const ownedAt = (rootPath: string) => ({
    ...operation,
    workspace: { workspaceId: "ws", rootPath },
  });
  const manifest = (extra: Record<string, unknown> = {}) =>
    file(
      "trip/app.publish.json",
      JSON.stringify({ entryPath: "index.html", inputs: ["index.html"], ...extra }),
    );

  describe("promote", () => {
    it("refuses a workspace the person joined, before asking the server", async () => {
      const { actions, sent } = shared([file("trip/index.html", "x")]);
      const joined = { ...operation, workspace: { ...operation.workspace, shareView: null } };
      await expect(actions.promote(joined, { publicationId, folder: "apps/trip" })).rejects.toThrow(
        "Only the workspace's owner",
      );
      expect(sent).toEqual([]);
    });

    it("refuses an app that calls outside services, and writes nothing", async () => {
      const root = await personalFolder();
      const external = {
        usage: {
          method: "GET",
          url: "https://api.example.com/v1/usage",
          secret: { name: "EXAMPLE_KEY", header: "X-Api-Key" },
        },
      };
      const { actions } = shared([manifest({ external }), file("trip/index.html", "x")]);
      await expect(
        actions.promote(ownedAt(root), { publicationId, folder: "apps/trip" }),
      ).rejects.toThrow("calls outside services");
      expect(await readdir(root)).toEqual([]);
    });

    it("refuses inputs outside the new folder, and writes nothing", async () => {
      const root = await personalFolder();
      const { actions } = shared([
        manifest({ inputs: ["index.html", "../notes.md"] }),
        file("trip/index.html", "x"),
      ]);
      await expect(
        actions.promote(ownedAt(root), { publicationId, folder: "apps/trip" }),
      ).rejects.toThrow("outside its own folder");
      expect(await readdir(root)).toEqual([]);
    });

    it("refuses a secret or reserved folder", async () => {
      const root = await personalFolder();
      const { actions } = shared([file("trip/index.html", "x")]);
      for (const folder of [".env", "apps/.env", "../apps", ".dohc/apps"])
        await expect(actions.promote(ownedAt(root), { publicationId, folder })).rejects.toThrow(
          "not a folder dohc can promote an app into",
        );
      expect(await readdir(root)).toEqual([]);
    });

    it("refuses a folder reached through a link, and writes nothing", async () => {
      const root = await personalFolder();
      await mkdir(join(root, "docs"));
      await symlink(join(root, "docs"), join(root, "apps"), "junction");
      const { actions, captured } = shared([file("trip/index.html", "x")]);
      await expect(
        actions.promote(ownedAt(root), { publicationId, folder: "apps/trip" }),
      ).rejects.toThrow("goes through a link");
      expect(await readdir(join(root, "docs"))).toEqual([]);
      expect(captured).toEqual([]);
    });
  });

  it("sends the relay only the sharing switch, whatever else the caller passed, even while sync is paused", async () => {
    const { actions, sent } = actionsAnswering(() => Response.json({ membersCanShare: true }));
    const input = { membersCanShare: true, cwd: "/w", actor: "agent" };
    await expect(actions.sharing(operation, input)).resolves.toEqual({ membersCanShare: true });
    expect(sent.map(({ body }) => body)).toEqual([{ membersCanShare: true }]);
  });
});
