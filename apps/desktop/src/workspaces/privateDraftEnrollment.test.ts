import { createHash } from "node:crypto";
import { draftSnapshot } from "./privateDraftReview";
import { mkdir, rename, rm, writeFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { draftEnrollment, mayHaveDraftOwner, type DraftSession } from "./privateDraftEnrollment";
import { createTestScratch } from "./testTemp";

async function setup() {
  const root = await createTestScratch("draft-proof-");
  const directory = join(root, "private");
  const rootPath = join(root, "workspace");
  await mkdir(rootPath);
  const serverUrl = "https://original.example";
  const session: DraftSession = {
    home: { workspaceId: "w", rootPath, remote: { serverUrl, ownerUserId: "a" } },
    binding: "a".repeat(64),
    generation: 1,
    attachmentId: Symbol("one"),
    credentials: { serverUrl, userId: "a", email: "a@example.com", token: "session" },
  };
  const read = (mode: "enroll" | "recover" = "recover") =>
    draftEnrollment(directory, () => ({ ...session }), mode);
  return { session, read, directory, rootPath };
}
it("matches the independent proof after a new session and never hands it to another owner", async () => {
  const { session, read, directory } = await setup();
  expect(await mayHaveDraftOwner(directory, "w")).toBe(false);
  const [a, retry] = await Promise.all([read("enroll"), read("enroll")]);
  expect(await mayHaveDraftOwner(directory, "w")).toBe(true);
  expect(await mayHaveDraftOwner(directory, "elsewhere")).toBe(false);
  expect(a?.stamp).toMatch(/^[a-f0-9]{32}$/u);
  expect(retry?.proof).toEqual(a?.proof);
  const credentials = session.credentials!;
  session.credentials = null;
  session.generation++;
  expect(a?.stillCurrent()).toBe(false);
  expect(await read()).toBeNull();
  session.credentials = { ...credentials, userId: "b" };
  expect(await read("enroll")).toBeNull();
  session.home.remote = { serverUrl: credentials.serverUrl, ownerUserId: "b" };
  expect(await read()).toBeNull();
  expect((await read("enroll"))?.stamp).not.toBe(a?.stamp);
  session.credentials = credentials;
  delete session.home.remote;
  session.attachmentId = Symbol("reopened");
  expect(await read("enroll")).toBeNull();
  expect((await read())?.proof).toBe(a?.proof);
  expect(a?.stillCurrent()).toBe(false);
  session.credentials = { ...credentials, serverUrl: "https://other.example" };
  expect(await read()).toBeNull();
  session.credentials = credentials;
  session.home.shareView = {} as NonNullable<DraftSession["home"]["shareView"]>;
  expect(await read()).toBeNull();
});
it("refuses a changed binding, a replaced folder and lost or corrupt proof", async () => {
  const { session, read, directory, rootPath } = await setup();
  const first = await read("enroll");
  session.binding = "b".repeat(64);
  expect(await read()).toBeNull();
  session.binding = "a".repeat(64);
  const old = rootPath + "-old";
  await rename(rootPath, old);
  await mkdir(rootPath);
  expect(first?.stillCurrent()).toBe(false);
  expect(await read()).toBeNull();
  session.home.rootPath = old;
  expect((await read())?.stamp).toEqual(first?.stamp);
  const proofFile = join(directory, (await readdir(directory))[0]!);
  await writeFile(proofFile, "broken");
  expect(await read("enroll")).toBeNull();
  await rm(proofFile);
  expect(await read()).toBeNull();
  expect((await read("enroll"))?.stamp).not.toBe(first?.stamp);
});

it("requires independent owner evidence for rebuild and recognizes an interrupted discard", async () => {
  const { session, read, directory, rootPath } = await setup();
  const digest = (s: string) => createHash("sha256").update(s).digest("hex");
  const token = "e".repeat(64);
  session.binding = digest(token);
  const { stamp } = (await read("enroll"))!;
  const nonce = "a".repeat(32);
  const staged = Buffer.from("pull-original_" + stamp + "_" + nonce).toString("hex") + ".0";
  const dir = join(rootPath, ".dohc", "engine", "private-pull");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "..", "ROOT_BINDING"), token);
  const incomplete = {
    workspace: "w",
    binding: session.binding,
    nonce,
    stamp,
    staged,
    sha256: digest("draft"),
    size: 5,
  };
  const witness = JSON.stringify({
    ...incomplete,
    path: "save.bin",
    atMs: 123,
    rescue: true,
    dacl: "D:P",
    fileId: "0".repeat(16) + "-" + "a".repeat(32),
  });
  const scan = () => draftSnapshot(rootPath, async () => {}, "w", directory);
  await writeFile(join(dir, nonce + ".draft"), JSON.stringify(incomplete));
  await writeFile(join(dir, staged), "draft");
  await expect(scan()).rejects.toThrow();
  await writeFile(join(dir, nonce + ".draft"), witness);
  await writeFile(join(dir, nonce + ".kept"), digest(witness));
  await writeFile(join(dir, ".dohc-record-0123456789abcdef.tmp"), "{");
  expect((await scan()).versions).toEqual([nonce + "." + digest(witness)]);
  await writeFile(join(dir, nonce + ".discarding"), digest(witness));
  expect((await scan()).versions).toHaveLength(1);
  await rm(join(directory, (await readdir(directory))[0]!));
  await expect(scan()).rejects.toThrow();
  await rm(join(dir, staged));
  expect((await scan()).versions).toEqual([]);
});
