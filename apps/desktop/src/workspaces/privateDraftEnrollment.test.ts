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
