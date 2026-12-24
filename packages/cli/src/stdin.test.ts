import { describe, expect, it } from "vitest";
import {
  CHAT_MESSAGE_TOO_LONG,
  MAX_CHAT_MESSAGE_BODY_BYTES,
} from "@dohc/workspace-contracts/chat-message-body";
import { readStdinText } from "./stdin";

const LIMIT = { bytes: MAX_CHAT_MESSAGE_BODY_BYTES, message: CHAT_MESSAGE_TOO_LONG };

async function* chunks(values: Array<string | Uint8Array>) {
  yield* values;
}

describe("stdin text", () => {
  it("preserves UTF-8 characters split across chunks at the byte limit", async () => {
    const body = "界".repeat(21_845) + "a";
    const bytes = Buffer.from(body);
    expect(await readStdinText(chunks([bytes.subarray(0, 1), bytes.subarray(1)]), LIMIT)).toBe(
      body,
    );
  });

  it("refuses text that isn't UTF-8 instead of replacing its characters", async () => {
    const windows1252 = Buffer.from([0x4a, 0x6f, 0x73, 0xe9, 0x0a]);
    await expect(readStdinText(chunks([windows1252]))).rejects.toThrow("UTF-8");
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("José", "utf16le")]);
    await expect(readStdinText(chunks([utf16]))).rejects.toThrow("UTF-8");
    expect(await readStdinText(chunks([Buffer.from("\uFEFFJosé")]))).toBe("\uFEFFJosé");
  });
});
