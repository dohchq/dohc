import { describe, expect, it } from "vitest";
import type { FileWriteResult } from "../server/fileWrites";
import { chatFilePath, renamedChatFilePath, saveChatFile, type ChatFileUpload } from "./chatFiles";

const first: ChatFileUpload = { path: "trip/photo.jpg", requestId: "key-1", bytesBase64: "AQID" };
const exists: FileWriteResult = { ok: false, refusal: "path-exists", reason: "exists" };

describe("chatFilePath", () => {
  it("puts a file in the chat's folder, or the workspace's root", () => {
    expect(chatFilePath("trip", "photo.jpg")).toBe("trip/photo.jpg");
    expect(chatFilePath("", "photo.jpg")).toBe("photo.jpg");
  });
});

describe("renamedChatFilePath", () => {
  it("adds the ID before the extension, and at the end of a name without one", () => {
    expect(renamedChatFilePath("trip/photo.jpg", "a1b2c3")).toBe("trip/photo-a1b2c3.jpg");
    expect(renamedChatFilePath("trip.v2/notes", "a1b2c3")).toBe("trip.v2/notes-a1b2c3");
    const long = `trip/${"a".repeat(251)}.jpg`;
    const renamed = renamedChatFilePath(long, "a1b2c3");
    expect(renamed.slice("trip/".length)).toHaveLength(255);
    expect(renamed).toMatch(/^trip\/a+-a1b2c3\.jpg$/u);
  });
});

describe("saveChatFile", () => {
  it("saves under a new name and a new key when the folder has the name, and says which it sent last", async () => {
    const sent: ChatFileUpload[] = [];
    const heard: string[] = [];
    const result = await saveChatFile(
      async (attempt) => {
        sent.push(attempt);
        return sent.length === 1 ? exists : { ok: true, path: attempt.path, objectId: "object-1" };
      },
      first,
      () => "f00dbeef-0000",
      (attempt) => heard.push(attempt.path),
    );
    expect(heard).toEqual(["trip/photo.jpg", "trip/photo-f00dbe.jpg"]);
    expect(result).toEqual({ ok: true, path: "trip/photo-f00dbe.jpg", objectId: "object-1" });
    expect(sent.map(({ path, requestId }) => [path, requestId])).toEqual([
      ["trip/photo.jpg", "key-1"],
      ["trip/photo-f00dbe.jpg", "f00dbeef-0000"],
    ]);
  });

  it("gives up after three names, and passes any other refusal on at once", async () => {
    let tries = 0;
    let id = 0;
    expect(
      await saveChatFile(
        async () => {
          tries += 1;
          return exists;
        },
        first,
        () => `id-${++id}`,
      ),
    ).toEqual(exists);
    expect(tries).toBe(3);
    const missing: FileWriteResult = { ok: false, refusal: "not-found", reason: "gone" };
    tries = 0;
    expect(
      await saveChatFile(
        async () => {
          tries += 1;
          return missing;
        },
        first,
        () => "id",
      ),
    ).toEqual(missing);
    expect(tries).toBe(1);
  });
});
