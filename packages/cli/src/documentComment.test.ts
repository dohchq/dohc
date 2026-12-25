import { describe, expect, it, vi } from "vitest";
import { executeCli } from "./index";
import {
  CHAT_MESSAGE_TOO_LONG,
  MAX_CHAT_MESSAGE_BODY_BYTES,
} from "@dohc/workspace-contracts/chat-message-body";
import * as stdin from "./stdin";

const base = ["document", "comment", "plan.md", "--title", "Budget"];

describe("document comment", () => {
  it("refuses oversized UTF-8 bodies before dispatch", async () => {
    for (const body of ["a".repeat(MAX_CHAT_MESSAGE_BODY_BYTES + 1), "界".repeat(21_846)]) {
      const request = vi.fn();
      expect(
        await executeCli({
          argv: [...base, "--text", body],
          request,
        }),
      ).toEqual({ exitCode: 1, stdout: "", stderr: `dohc: ${CHAT_MESSAGE_TOO_LONG}\n` });
      expect(request).not.toHaveBeenCalled();
    }
  });

  it("stops reading a comment pipe as soon as it exceeds the limit", async () => {
    let chunksRead = 0;
    let closed = false;
    async function* pipe() {
      try {
        chunksRead += 1;
        yield Buffer.alloc(MAX_CHAT_MESSAGE_BODY_BYTES, "a");
        chunksRead += 1;
        yield Buffer.from("界");
        chunksRead += 1;
        throw new Error("The remaining pipe must not be read.");
      } finally {
        closed = true;
      }
    }
    const readStdinText = stdin.readStdinText;
    const spy = vi
      .spyOn(stdin, "readStdinText")
      .mockImplementation((_stream, limit) => readStdinText(pipe(), limit));
    const request = vi.fn();
    try {
      expect(await executeCli({ argv: [...base, "-"], request })).toEqual({
        exitCode: 1,
        stdout: "",
        stderr: `dohc: ${CHAT_MESSAGE_TOO_LONG}\n`,
      });
      expect(spy).toHaveBeenCalledWith(process.stdin, {
        bytes: MAX_CHAT_MESSAGE_BODY_BYTES,
        message: CHAT_MESSAGE_TOO_LONG,
      });
      expect(chunksRead).toBe(2);
      expect(closed).toBe(true);
      expect(request).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});
