import { describe, expect, it, vi } from "vitest";
import { sharingWords } from "@dohc/interface-words/sharing";
import { workspaceWords } from "@dohc/interface-words/workspace";
import { createServerClient } from "./client";
import { readReceivedFile } from "./receivedFile";
import { testServer, type Answer } from "./testServer";
import { receivedPath, type OpenedCanvas } from "./receivedCanvases";

vi.mock("expo-document-picker", () => ({}));
vi.mock("expo-image-picker", () => ({}));
vi.mock("expo-file-system", () => ({}));

const revision = "r".repeat(43);
const path = receivedPath + "/share-1/files/" + revision;
const canvas: OpenedCanvas = {
  ok: true,
  shareId: "share-1",
  sender: "Ada",
  title: "Print fair",
  access: "view",
  files: [],
};
function fixture(...answers: Answer[]) {
  const server = testServer();
  const signal = new AbortController().signal;
  const client = createServerClient({ ...server, signal, token: "phone" });
  server.on("GET", path, ...answers);
  return {
    server,
    read: (
      name: string,
      contentKind: "text" | "binary" = "text",
      signal = new AbortController().signal,
    ) => readReceivedFile(client, canvas, { path: name, contentKind, revision }, signal),
  };
}

describe("named file previews", () => {
  it("only reads the selected revision under the phone session and keeps links inert", async () => {
    const text = "See [prices](https://example.test)";
    const { server, read } = fixture(
      { status: 200, bytes: new TextEncoder().encode(text) },
      "offline",
      { status: 404 },
    );
    expect(await read("price list.md")).toEqual({ kind: "text", text });
    expect(server.paths()).toEqual(["GET " + path]);
    expect(server.calls[0]?.headers.authorization).toBe("Bearer phone");
    await expect(read("price list.md")).rejects.toMatchObject({ problem: "offline" });
    await expect(read("price list.md")).rejects.toMatchObject({ problem: "not-found" });
  });
  it("does not download unpreviewable binaries or active documents", async () => {
    const { server, read } = fixture();
    for (const name of ["a.pdf", "a.svg", "a.html"])
      expect((await read(name)).kind).toBe("unavailable");
    expect((await read("a.zip", "binary")).kind).toBe("unavailable");
    expect(server.paths()).toEqual([]);
  });
  it("checks photo signatures, pixel and byte bounds before native decode", async () => {
    const header = [137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82];
    const { read } = fixture(
      { status: 200, bytes: new TextEncoder().encode("<svg/>") },
      { status: 200, bytes: Uint8Array.from([...header, 0, 0, 32, 0, 0, 0, 32, 0]) },
      { status: 200, headers: { "content-length": String(6 * 1024 * 1024) } },
      { status: 200, bytes: Uint8Array.from([...header, 0, 0, 0, 1, 0, 0, 0, 1]) },
      { status: 200, bytes: Uint8Array.from([255, 216, 255, 192, 0, 8, 8, 0, 1, 0, 1, 0]) },
    );
    expect((await read("a.png", "binary")).kind).toBe("unavailable");
    expect(await read("a.png", "binary")).toEqual({
      kind: "unavailable",
      reason: "This file has 67,108,864 pixels. The preview limit is 16,000,000 pixels.",
    });
    expect((await read("a.png", "binary")).kind).toBe("unavailable");
    expect(await read("a.png", "binary")).toMatchObject({
      kind: "picture",
      uri: expect.stringMatching(/^data:image\/png;base64,/),
    });
    expect(await read("a.jpg", "binary")).toMatchObject({
      kind: "picture",
      uri: expect.stringMatching(/^data:image\/jpeg;base64,/),
    });
  });
  it("lets the canvas retry a count refusal without changing the selected revision", async () => {
    const { read } = fixture(
      {
        status: 413,
        body: {
          ok: false,
          code: "payload_too_large",
          previewLimit: { unit: "files", limit: 2, atLeast: 3 },
        },
      },
      { status: 200, bytes: new TextEncoder().encode("Restored") },
    );
    await expect(read("note.txt")).rejects.toMatchObject({
      status: 413,
      previewLimit: { unit: "files" },
    });
    expect(await read("note.txt")).toEqual({ kind: "text", text: "Restored" });
  });
  it("shows exact bytes and ignores unsafe, ambiguous or missing preview sizes", async () => {
    const bytes = { unit: "bytes", limit: 524288, actual: 524289 };
    const refusal = (previewLimit: unknown) => ({
      status: 413,
      body: { ok: false, code: "payload_too_large", error: "private", previewLimit },
    });
    const invalid = [
      undefined,
      { ...bytes, unit: "pixels" },
      { ...bytes, atLeast: 524289 },
      ...[524288, -1, 524289.5, "524289", Number.MAX_SAFE_INTEGER + 1].map((actual) => ({
        ...bytes,
        actual,
      })),
    ];
    const { read } = fixture(refusal(bytes), ...invalid.map(refusal));
    expect(await read("note.txt")).toEqual({
      kind: "unavailable",
      reason: "This file has 524,289 bytes. The preview limit is 524,288 bytes.",
    });
    for (const _ of invalid)
      expect(await read("note.txt")).toEqual({
        kind: "unavailable",
        reason: workspaceWords.fileTextTooLarge,
      });
  });
  it("keeps an unsafe PNG product out of the message and native decoder", async () => {
    const { read } = fixture({
      status: 200,
      bytes: Uint8Array.from([
        137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 127, 255, 255, 255, 127, 255,
        255, 255,
      ]),
    });
    expect(await read("wide.png", "binary")).toEqual({
      kind: "unavailable",
      reason: sharingWords.filePreviewLimit,
    });
  });
  it("aborts an old download on leaving the file", async () => {
    const { read } = fixture({ status: 200, bytes: new TextEncoder().encode("old") });
    const controller = new AbortController();
    const reading = read("old.md", "text", controller.signal);
    controller.abort();
    await expect(reading).rejects.toMatchObject({ problem: "cancelled" });
  });
});
