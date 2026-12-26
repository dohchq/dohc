import { DohcCliError } from "@dohc/cli/errors";
import { type CliRequestWithoutToken, type CliResultByVerb } from "@dohc/cli/protocol";
import { access, readdir } from "node:fs/promises";
import { withWorkspace } from "./testWorkspace";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  deleteMessage,
  DOHC_TRANSPORT_UNAVAILABLE_REASON,
  replyToChat,
  startGroupChat,
  type ToolContext,
} from "./tools";

const threadId = "thread-1";
const messageId = "message-1";

describe("desktop CLI proxy", () => {
  it("reports a desktop refusal as a failed tool result carrying the desktop's reason", async () => {
    await withWorkspace(async (base) => {
      const ctx: ToolContext = {
        ...base,
        request: async (request) => {
          throw new DohcCliError(
            request.verb === "post"
              ? "dohc: No Group matches nope. Run dohc chat groups to list them."
              : "dohc: message is not an open decision: msg_1",
          );
        },
      };

      await expect(startGroupChat(ctx, { group: "nope", body: "Must not post" })).resolves.toEqual({
        ok: false,
        reason: "dohc: No Group matches nope. Run dohc chat groups to list them.",
      });
      await expect(
        replyToChat(ctx, { threadId, resolve: messageId, body: "Must not post" }),
      ).resolves.toEqual({
        ok: false,
        reason: "dohc: message is not an open decision: msg_1",
      });
    });
  });

  it("always asks for the owner-only rule when it deletes a message", async () => {
    await withWorkspace(async (base) => {
      const request = vi.fn(
        async (_request: CliRequestWithoutToken) =>
          ({ threadId, messageId, deleted: true }) satisfies CliResultByVerb["chatDelete"],
      );
      const ctx = { ...base, runId: "run_1", request };

      await expect(deleteMessage(ctx, { messageId })).resolves.toEqual({
        ok: true,
        threadId: "thread-1",
        messageId: "message-1",
        deleted: true,
      });

      expect(request.mock.calls.map(([call]) => [call.verb, call.args])).toEqual([
        ["chatDelete", { cwd: base.root, actor: "agent", message: messageId, ownerOnly: true }],
      ]);
    });
  });
});

describe("desktop unavailable failures", () => {
  it("write tools with desktop down return ok:false and do not touch the filesystem", async () => {
    await withWorkspace(async (base) => {
      const ctx: ToolContext = {
        ...base,
        request: async () => {
          throw new DohcCliError("desktop app not running");
        },
      };

      await expect(
        startGroupChat(ctx, { group: "general", body: "Must not be stored" }),
      ).resolves.toEqual({
        ok: false,
        reason: DOHC_TRANSPORT_UNAVAILABLE_REASON,
      });
      await expect(replyToChat(ctx, { threadId, body: "Must not be stored" })).resolves.toEqual({
        ok: false,
        reason: DOHC_TRANSPORT_UNAVAILABLE_REASON,
      });
      await expect(readdir(base.root)).resolves.toEqual([]);
      await expect(readdir(base.home)).resolves.toEqual([]);
      await expect(access(join(base.root, ".dohc"))).rejects.toMatchObject({ code: "ENOENT" });
    });
  });
});
