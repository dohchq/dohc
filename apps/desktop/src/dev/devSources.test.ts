import { appendFile, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createDevSources } from "./devSources";

let root: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "dohc-dev-sources-")));
  await mkdir(join(root, "app", "parts"), { recursive: true });
  await mkdir(join(root, "lists"));
  await writeFile(join(root, "app", "app.publish.json"), "{}");
  await writeFile(join(root, "app", "index.tsx"), "one");
  await writeFile(join(root, "app", "parts", "row.tsx"), "row");
  await writeFile(join(root, "lists", "dataset.json"), "{}");
});
afterEach(() => rm(root, { recursive: true, force: true }));

const bounds = { maxInputFiles: 10, maxInputBytes: 100 };
const { signal } = new AbortController();
const sources = () => createDevSources({ root, appRoot: "app" });
const capture = (from: ReturnType<typeof sources>, ...paths: string[]) =>
  from.adapter.captureSourceMetadata({
    workspaceId: "w",
    versionId: "main",
    paths,
    bounds,
    signal,
  });
const list = async (from: ReturnType<typeof sources>, under?: string) =>
  (await from.adapter.listTextFileMetadata({ workspaceId: "w", versionId: "main", under })).map(
    ({ path }) => path,
  );

it("keeps one build on one save, and reports the save after it", async () => {
  const build = sources();
  const metadata = await capture(build, "app/index.tsx");
  expect(await build.changed()).toBe(false);
  await appendFile(join(root, "app", "index.tsx"), " two");

  const again = await capture(build, "app/index.tsx");
  expect(again.sourceDigest).toBe(metadata.sourceDigest);
  const [file] = await build.adapter.hydrateCapturedSources(again, signal);
  expect(Buffer.from(file!.bytes).toString()).toBe("one");
  expect(await build.changed()).toBe(true);
  expect((await capture(sources(), "app/index.tsx")).sourceDigest).not.toBe(metadata.sourceDigest);
});

it("notices a file added to the app folder, and one that was missing", async () => {
  const listed = sources();
  expect(await list(listed, "app")).toEqual([
    "app/app.publish.json",
    "app/index.tsx",
    "app/parts/row.tsx",
  ]);
  // A log that grows in the app folder starts no build. Nothing read the file.
  await appendFile(join(root, "app", "parts", "row.tsx"), "more");
  expect(await listed.changed()).toBe(false);
  await writeFile(join(root, "app", "parts", "cell.tsx"), "cell");
  expect(await listed.changed()).toBe(true);

  const waiting = sources();
  await expect(capture(waiting, "later/dataset.json")).rejects.toThrow(
    `later/dataset.json does not exist in ${root}. Paths in app.publish.json and --migration start at that folder. Use --root to choose another.`,
  );
  // Its folder is not there yet, so the one above it says when it arrives.
  expect(await waiting.folders()).toContain(root);
  await mkdir(join(root, "later"));
  await writeFile(join(root, "later", "dataset.json"), "{}");
  expect(await waiting.changed()).toBe(true);
});

it("answers for the workspace with only the Collections this build read", async () => {
  const build = sources();
  await writeFile(join(root, "dataset.json"), "{}");
  expect(await list(build)).toEqual([]);
  await capture(build, "app/index.tsx", "lists/dataset.json");
  expect(await list(build)).toEqual(["lists/dataset.json"]);
  expect(await build.folders()).toContain(join(root, "lists"));
});

it("leaves out hidden files", async () => {
  await writeFile(join(root, "app", ".env"), "KEY=1");
  await mkdir(join(root, "app", ".git"));
  await writeFile(join(root, "app", ".git", "config"), "");
  expect(await list(sources(), "app")).not.toEqual(
    expect.arrayContaining([expect.stringContaining("/.")]),
  );
});

it("leaves a dataset.json that the app does not use unread", async () => {
  await mkdir(join(root, "app", "backup"));
  await writeFile(join(root, "app", "dataset.json"), "{}");
  await writeFile(join(root, "app", "backup", "dataset.json"), "{}");
  const build = sources();
  await list(build, "app");
  expect(await list(build)).toEqual(["app/dataset.json"]);
});

it("refuses to read through a link", async () => {
  const outside = join(root, "outside");
  await mkdir(outside);
  await writeFile(join(outside, "secret.ts"), "secret");
  // Windows lets anyone make a junction. A link to a file there needs a privilege.
  await symlink(outside, join(root, "app", "linked"), "junction");
  await expect(capture(sources(), "app/linked/secret.ts")).rejects.toThrow(
    "app/linked/secret.ts is a link. dohc-dev reads only real files. Copy the file there.",
  );
  const listed = sources();
  await expect(list(listed, "app")).rejects.toThrow("app/linked is a link.");

  // A real folder in a link's place starts the next build, so the folder that holds the link is watched.
  await symlink(outside, join(root, "shared"), "junction");
  await mkdir(join(outside, "stock"));
  const shared = sources();
  await expect(capture(shared, "shared/stock/dataset.json")).rejects.toThrow("is a link.");
  expect(await shared.folders()).toContain(root);
  expect(await shared.folders()).not.toContain(join(root, "shared", "stock"));

  // The same for the app's own folder.
  await rm(join(root, "app"), { recursive: true });
  await symlink(outside, join(root, "app"), "junction");
  expect(await listed.folders()).toEqual([root]);
});

it("says how large the app is when it is too large", async () => {
  await writeFile(join(root, "app", "index.tsx"), "x".repeat(101));
  await expect(capture(sources(), "app/index.tsx")).rejects.toThrow(
    "app/index.tsx is 101 bytes. The limit is 100 bytes.",
  );
});

it("keeps watching an app folder with too many files, and notices when some leave", async () => {
  const build = createDevSources({ root, appRoot: "app", maxFiles: 2 });
  await expect(list(build, "app")).rejects.toThrow(
    "app has more than 2 files. dohc-dev reads an app folder of up to 2 files.",
  );
  expect(await build.folders()).toContain(join(root, "app"));
  expect(await build.changed()).toBe(false);
  await rm(join(root, "app", "parts"), { recursive: true });
  expect(await build.changed()).toBe(true);
});
