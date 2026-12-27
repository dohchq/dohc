import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { compileClosedApp } from "./closedAppCompiler";
import { prepareOwnerAppPublication } from "./ownerAppPublication";
import { openStagedExample } from "../testing/stagedExample";
import { sourceCaptureAdapter } from "../testing/sourceCaptureAdapter";

const EXAMPLE_ROOT = resolve(import.meta.dirname, "../../../../examples/lightbox");
async function exampleFiles() {
  const names = (await readdir(EXAMPLE_ROOT, { recursive: true, withFileTypes: true }))
    .filter(
      (entry) =>
        entry.isFile() &&
        entry.name !== "README.md" &&
        !entry.name.endsWith(".test.ts") &&
        !entry.name.endsWith(".test.mts"),
    )
    .map((entry) => join(entry.parentPath, entry.name));
  return new Map(
    await Promise.all(
      names.map(
        async (path) =>
          [
            `lightbox/${path.slice(EXAMPLE_ROOT.length + 1).replaceAll("\\", "/")}`,
            await readFile(path, "utf8"),
          ] as const,
      ),
    ),
  );
}

const openWorkspace = () =>
  openStagedExample({
    name: "lightbox",
    personId: "person-local",
    capacityBytes: 64 * 1024 * 1024,
    lookupApproved: true,
  });

it("stages the Lightbox studio and client portal, and a portal can read a photo file only while it is published", async () => {
  const { host, staged } = await openWorkspace();
  const files = await exampleFiles();
  const signal = new AbortController().signal;
  const install = async (appRoot: string) => {
    const summary = await staged.stage({
      appRoot,
      deferredWrites: [],
      adapter: sourceCaptureAdapter(files),
      signal,
    });
    return staged.approve({
      stageId: summary.stageId,
      reviewDigest: summary.reviewDigest,
      fromWindow: true,
      signal,
    });
  };
  const studio = await install("lightbox");
  const portal = await install("lightbox/portal");
  expect(host.list().datasets).toHaveLength(1);

  let key = 0;
  const call = async <T>(app: typeof studio, operation: string, input: unknown) =>
    (
      (await host.apps.request(app.publicationId, "invoke", {
        authorityRevision: app.authorityRevision,
        operation,
        idempotencyKey: `k${key++}`,
        input,
      })) as { result: T }
    ).result;

  await expect(call(portal, "listShoots", {})).rejects.toThrow("not approved for the app");
  const { shoots } = await call<{ shoots: { id: string; accessCode: string }[] }>(
    studio,
    "listShoots",
    {},
  );
  const positano = shoots.find((shoot) => shoot.id === "shoot_positano")!;

  const jpeg = Buffer.from([
    0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 0xff, 0xd9,
  ]);
  const uploaded = (await host.apps.request(studio.publicationId, "upload", {
    authorityRevision: studio.authorityRevision,
    idempotencyKey: "photo",
    name: "IMG_2041.jpg",
    contentType: "image/jpeg",
    byteLength: jpeg.byteLength,
    bytes: Uint8Array.from(jpeg),
  })) as { file: { fileId: string } };
  const preview = Uint8Array.from([...jpeg.subarray(0, 11), 2, 0xff, 0xd9]);
  const previewed = (await host.apps.request(studio.publicationId, "upload", {
    authorityRevision: studio.authorityRevision,
    idempotencyKey: "photo-preview",
    name: "IMG_2041-preview.jpg",
    contentType: "image/jpeg",
    byteLength: preview.byteLength,
    bytes: preview,
  })) as { file: { fileId: string } };
  const asset = await call<{ id: string; published: boolean }>(studio, "uploadAsset", {
    shootId: positano.id,
    fileId: uploaded.file.fileId,
    previewFileId: previewed.file.fileId,
    width: 3000,
    height: 2000,
  });
  expect(asset).toMatchObject({ published: false });

  const read = (
    app: typeof studio,
    operation: string,
    input: object,
    fileId = uploaded.file.fileId,
  ) =>
    host.apps.readBrowserFile(app.publicationId, {
      authorityRevision: app.authorityRevision,
      fileId,
      operation,
      input,
    });
  const portalInput = { code: positano.accessCode, assetId: asset.id };
  expect(await read(studio, "studioFileAccess", { assetId: asset.id })).toMatchObject({
    bytes: Uint8Array.from(jpeg),
  });
  await expect(read(portal, "assetFileAccess", portalInput)).rejects.toThrow(
    "is not in the gallery",
  );
  await expect(read(portal, "studioFileAccess", { assetId: asset.id })).rejects.toThrow(
    "approved read action",
  );

  await call(studio, "publishAsset", { assetIds: [asset.id], published: true });
  expect(
    await read(portal, "assetFileAccess", { ...portalInput, preview: true }, previewed.file.fileId),
  ).toMatchObject({ bytes: preview });
  await expect(read(portal, "assetFileAccess", portalInput)).rejects.toThrow(
    "once your photographer delivers the gallery",
  );
  await call(studio, "updateShoot", { shootId: positano.id, status: "delivered" });
  expect(await read(portal, "assetFileAccess", portalInput)).toMatchObject({
    bytes: Uint8Array.from(jpeg),
  });
  await call(studio, "updateShoot", { shootId: positano.id, status: "proofing" });

  const gallery = await call<{ assets: { id: string }[] }>(portal, "listPublishedAssets", {
    code: positano.accessCode,
  });
  expect(gallery.assets.map((item) => item.id)).toContain(asset.id);
  expect(JSON.stringify(gallery)).not.toMatch(/internal|rate|accessCode|rating/i);

  await call(studio, "publishAsset", { assetIds: [asset.id], published: false });
  await expect(read(portal, "assetFileAccess", portalInput)).rejects.toThrow(
    "is not in the gallery",
  );
});

it("prepares the client portal from a share link scoped only to lightbox/portal without exposing proofing files", async () => {
  const { host, staged } = await openWorkspace();
  const files = await exampleFiles();
  const signal = new AbortController().signal;
  const summary = await staged.stage({
    appRoot: "lightbox",
    deferredWrites: [],
    adapter: sourceCaptureAdapter(files),
    signal,
  });
  await staged.approve({
    stageId: summary.stageId,
    reviewDigest: summary.reviewDigest,
    fromWindow: true,
    signal,
  });

  const prepared = await prepareOwnerAppPublication(
    {
      workspaceId: "w",
      appRoot: "lightbox/portal",
      shareId: "share-portal",
      grantId: "grant-portal",
    },
    {
      shareId: "share-portal",
      grantId: "grant-portal",
      generation: 1,
      status: "active",
      revokedAtMs: null,
      selector: { paths: ["lightbox/portal"], versionId: null },
    },
    {
      deferredWrites: [],
      adapter: sourceCaptureAdapter(files),
      signal,
      assertCurrent() {},
      compile: compileClosedApp,
      resolveDatasetRevision: async (lookup) => host.approvedArtifacts(lookup.datasetId).revision,
    },
  );
  const inputPaths = prepared.candidate.inputs.map((entry) => entry.path);
  expect(inputPaths.length).toBeGreaterThan(0);
  expect(inputPaths.every((path) => path.startsWith("lightbox/portal/"))).toBe(true);
  expect(inputPaths.some((path) => path.includes("proofing") || path.endsWith("studio.tsx"))).toBe(
    false,
  );
});
