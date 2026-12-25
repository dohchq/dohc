import { expect, it, vi } from "vitest";
import type { LargeFileSync } from "../ipc/bridgeContract";
import { largeFileNote, missingFileNote } from "../renderer/canvas/largeFileSyncWords";
import type { LargeFilesSent } from "./engineRelayClient";
import { readLargeFileSync } from "./largeFileSync";

const MB = 1024 * 1024;
const nothingSent: LargeFilesSent = {
  accepted: true,
  hasChanges: false,
  hasMore: false,
  refused: [],
};
const refused = (code: string): LargeFilesSent => ({
  ...nothingSent,
  refused: [{ versionId: "main", objectId: "film", sha256: "a".repeat(64), code }],
});
const upload = { objectId: "film", byteLength: 48 * MB, storedBytes: 20 * MB };
const server = (answer: { uploads?: unknown[]; sent?: string[] }) => () =>
  Response.json({
    ok: true,
    uploads: [],
    sent: [],
    usage: { usedBytes: 1012 * MB, limitBytes: 1024 * MB },
    ...answer,
  });

async function read(answer: () => Response, lastSent?: LargeFilesSent) {
  const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => answer());
  const result = await readLargeFileSync({
    workspaceId: "home",
    files: {
      unsent: [{ path: "film.mov", objectId: "film", byteLength: 48 * MB }],
      missing: [{ reference: "widget", objectId: "film" }],
    },
    lastSent,
    relay: { baseUrl: "https://server.test/", token: "token", fetch },
  });
  expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
    "https://server.test/sync/home/files?object=film",
  ]);
  expect(result.files.map(({ path }) => path)).toEqual(["film.mov"]);
  expect(result.missing.map(({ reference }) => reference)).toEqual(["widget"]);
  return [largeFileNote(result.files[0]!.sync), missingFileNote(result.missing[0]!.sync)];
}

const notHere =
  "This file isn’t on this computer yet. The computer it was added on hasn’t sent it.";

it.each<{
  when: string;
  answer: () => Response;
  lastSent?: LargeFilesSent;
  here: string;
  there: string;
}>([
  { when: "nothing was sent yet", answer: server({}), here: "Waiting to sync", there: notHere },
  {
    when: "part of it was sent",
    answer: server({ uploads: [upload] }),
    lastSent: nothingSent,
    here: "Syncing… 41%",
    there: "This file is on its way. The other computer has sent 41%.",
  },
  {
    // An edit is on its way while the other computer still waits for the file.
    when: "the server has it",
    answer: server({ uploads: [upload], sent: ["film"] }),
    here: "Syncing… 41%",
    there: "This file is on its way to this computer.",
  },
  {
    when: "the server takes no large files",
    answer: () => Response.json({ ok: false, code: "not_found" }, { status: 404 }),
    lastSent: { accepted: false },
    here: "Only on this computer. This server doesn’t take files over 10 MB.",
    there:
      "This file isn’t on this computer. This server doesn’t take files over 10 MB, so they stay on the computer they were added on.",
  },
  {
    when: "the server has no room for it",
    answer: server({}),
    lastSent: refused("QUOTA_EXCEEDED"),
    here: "Not synced. This file is 48 MB, and 12 MB of 1 GB is free on the server.",
    there: notHere,
  },
  {
    when: "the server had no room and is out of reach now",
    answer: () => new Response(null, { status: 503 }),
    lastSent: refused("QUOTA_EXCEEDED"),
    here: "Not synced. This file is 48 MB, and the server has no room for it.",
    there: notHere,
  },
  {
    when: "the server refused it for another reason",
    answer: server({}),
    lastSent: refused("INVALID_PARAMS"),
    here: "Not synced. The server didn’t take this file. dohc will try again.",
    there: notHere,
  },
])("says on both computers where a large file is when $when", async (at) => {
  expect(await read(at.answer, at.lastSent)).toEqual([at.here, at.there]);
});

it("asks the server nothing when every file is everywhere", async () => {
  const fetch = vi.fn();
  const none: { files: { sync: LargeFileSync }[]; missing: { sync: LargeFileSync }[] } =
    await readLargeFileSync({
      workspaceId: "home",
      files: { unsent: [], missing: [] },
      lastSent: nothingSent,
      relay: { baseUrl: "https://server.test", token: "token", fetch },
    });
  expect(none).toEqual({ files: [], missing: [] });
  expect(fetch).not.toHaveBeenCalled();
});
