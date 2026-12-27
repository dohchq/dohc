import { afterEach, expect, it } from "vitest";
import {
  appendLog,
  claimWorkspace,
  closeTestStorages,
  createShare,
  logOp,
  moment,
  putBlob,
  request,
  resetOpSeq,
  sha256,
  testHandler,
  testStorage,
} from "./testing";
import { MAX_OPS_PER_REQUEST, MAX_PAGE_UPDATE_BYTES, MAX_PAGE_UPDATES_BYTES } from "./wireLimits";

afterEach(closeTestStorages);

const LOG = "/sync/workspace/log?since=0";
type ServedOp = { opKind: string; update?: string };

const bytes = (length: number, seed: number) =>
  Uint8Array.from({ length }, (_, index) => (seed * 31 + index * 7 + (index >> 8)) % 256);

function typed(update: Uint8Array | string, isBaseState = false) {
  return logOp("ydoc.update", {
    versionId: "main",
    objectId: "object-note",
    path: "note.md",
    contentKind: "richdoc",
    updateBlobSha256: typeof update === "string" ? update : sha256(update),
    lineageClaimId: "a".repeat(64),
    isBaseState,
  });
}

async function workspace() {
  resetOpSeq();
  const h = testHandler(await testStorage());
  await claimWorkspace(h, "owner", "workspace");
  const read = async (path: string, user = "owner") => {
    const response = await h(request(user, path));
    return { status: response.status, text: await response.text() };
  };
  const ops = async (path: string, user = "owner") =>
    JSON.parse((await read(path, user)).text).ops as ServedOp[];
  return { h, read, ops };
}

it("sends small typed updates with the owner's log when asked, and changes nothing else", async () => {
  const { h, read, ops } = await workspace();
  const small = bytes(24, 1);
  const largest = bytes(MAX_PAGE_UPDATE_BYTES, 2);
  const tooLarge = bytes(MAX_PAGE_UPDATE_BYTES + 1, 3);
  const base = bytes(24, 4);
  for (const content of [small, largest, tooLarge, base, "saved"])
    await putBlob(h, "owner", "workspace", content);
  await appendLog(h, "owner", "workspace", [
    typed(small),
    typed(largest),
    typed(tooLarge),
    typed(base, true),
    moment("note.md", "saved", { objectId: "object-note" }),
  ]);

  const asked = await ops(`${LOG}&updates=true`);
  expect(asked.map((op) => op.update)).toEqual([
    Buffer.from(small).toString("base64"),
    Buffer.from(largest).toString("base64"),
    undefined,
    undefined,
    undefined,
  ]);

  // A desktop that doesn't ask gets the answer it always got.
  const plain = await read(LOG);
  expect(plain.text).not.toContain('"update"');
  expect(asked.map(({ update: _, ...op }) => op)).toEqual(JSON.parse(plain.text).ops);
  expect(await read(`${LOG}&updates=1`)).toEqual(plain);
});

it("keeps a full page of the largest updates small enough for a slow connection", async () => {
  const { h, read } = await workspace();
  const update = bytes(MAX_PAGE_UPDATE_BYTES, 1);
  await putBlob(h, "owner", "workspace", update);
  const rows = Array.from({ length: MAX_OPS_PER_REQUEST }, () => typed(update));
  await appendLog(h, "owner", "workspace", rows);

  const { text } = await read(`${LOG}&limit=${MAX_OPS_PER_REQUEST}&updates=true`);
  const page = JSON.parse(text).ops as ServedOp[];
  expect(page).toHaveLength(MAX_OPS_PER_REQUEST);
  expect(page.filter((op) => op.update)).toHaveLength(
    MAX_PAGE_UPDATES_BYTES / MAX_PAGE_UPDATE_BYTES,
  );
  // 16 KiB a second, the slowest connection a file is sent over, for the 30 seconds a page may take.
  expect(Buffer.byteLength(text)).toBeLessThan(30 * 16 * 1024);
});

it("sends no updates to other accounts or in a share's log", async () => {
  const { h, read, ops } = await workspace();
  const update = bytes(24, 1);
  await putBlob(h, "owner", "workspace", update);
  await putBlob(h, "owner", "workspace", "saved");
  await appendLog(h, "owner", "workspace", [
    moment("note.md", "saved", { objectId: "object-note" }),
    typed(update),
  ]);
  const share = await createShare(h, "owner", "workspace", {
    paths: ["note.md"],
    access: "edit",
    recipientEmail: "reader@dohc.test",
  });

  const refused = await read(LOG, "reader");
  expect(refused.status).toBeGreaterThanOrEqual(400);
  expect(await read(`${LOG}&updates=true`, "reader")).toEqual(refused);

  const shared = await ops(`/sync/shares/${share}/log?since=0&updates=true`, "reader");
  // A share's log leaves out the rows of typed updates too.
  expect(shared.map((op) => op.opKind)).toEqual(["moment.append"]);
  expect(shared[0]).not.toHaveProperty("update");
});
