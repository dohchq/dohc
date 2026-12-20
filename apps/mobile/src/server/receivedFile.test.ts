import { describe, expect, it, vi } from "vitest";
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
    for (let i = 0; i < 3; i++) expect((await read("a.png", "binary")).kind).toBe("unavailable");
    expect(await read("a.png", "binary")).toMatchObject({
      kind: "picture",
      uri: expect.stringMatching(/^data:image\/png;base64,/),
    });
    expect(await read("a.jpg", "binary")).toMatchObject({
      kind: "picture",
      uri: expect.stringMatching(/^data:image\/jpeg;base64,/),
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
