import { describe, expect, it, vi } from "vitest";
import { executeCli } from "./index";
import type { CliRequestWithoutToken } from "./protocol";

const sampleConversation = {
  conversationId: "conv_1",
  person: { personId: "bob", name: "Bob", blocked: false },
  last: {
    seq: 2,
    messageId: "m2",
    authorId: "bob",
    authorName: "Bob",
    body: "See you at 5",
    createdAtMs: 2000,
  },
  unread: 1,
};

describe("dohc direct", () => {
  it("lists, reads, sends, marks read, and blocks outside a workspace folder", async () => {
    const sentRequests: CliRequestWithoutToken[] = [];
    const request = vi.fn(async (req: CliRequestWithoutToken) => {
      sentRequests.push(req);
      if (req.verb === "directList")
        return { ok: true, viewerId: "ann", conversations: [sampleConversation] };
      if (req.verb === "directRead")
        return {
          ok: true,
          conversationId: "conv_1",
          messages: [sampleConversation.last],
          more: true,
        };
      if (req.verb === "directSend") return { ok: true, conversationId: "conv_1", seq: 3 };
      if (req.verb === "directMarkRead") return { ok: true, conversationId: "conv_1", seq: 2 };
      if (req.verb === "directBlock") return { ok: true, conversationId: "conv_1", blocked: false };
      throw new Error(`unexpected verb ${req.verb}`);
    });

    const list = await executeCli({ argv: ["direct", "list"], cwd: "/outside", env: {}, request });
    expect(list.exitCode).toBe(0);
    expect(list.stdout).toContain("conv_1");
    expect(list.stdout).toContain("Bob (1 unread)");

    const read = await executeCli({
      argv: ["direct", "read", "conv_1", "--before", "10", "--limit", "25"],
      cwd: "/outside",
      env: {},
      request,
    });
    expect(read.exitCode).toBe(0);
    expect(read.stdout).toContain("#2 Bob: See you at 5");
    expect(read.stdout).toContain("--before 2");

    const send = await executeCli({
      argv: ["direct", "send", "conv_1", "On", "my", "way"],
      cwd: "/outside",
      env: {},
      request,
    });
    expect(send.exitCode).toBe(0);
    expect(send.stdout).toBe("Sent #3 in conv_1.\n");

    const sendStdin = await executeCli({
      argv: ["direct", "send", "conv_1", "--stdin", "--message-id", "retry_1"],
      cwd: "/outside",
      env: {},
      readStdin: async () => "From stdin",
      request,
    });
    expect(sendStdin.exitCode).toBe(0);

    const mark = await executeCli({
      argv: ["direct", "mark-read", "conv_1", "2"],
      cwd: "/outside",
      env: {},
      request,
    });
    expect(mark.exitCode).toBe(0);
    expect(mark.stdout).toBe("Marked conv_1 read through #2.\n");

    const unblock = await executeCli({
      argv: ["direct", "block", "conv_1", "--unblock"],
      cwd: "/outside",
      env: {},
      request,
    });
    expect(unblock.exitCode).toBe(0);
    expect(unblock.stdout).toBe("Unblocked conv_1.\n");

    expect(sentRequests.map((r) => r.verb)).toEqual([
      "directList",
      "directRead",
      "directSend",
      "directSend",
      "directMarkRead",
      "directBlock",
    ]);
    expect(sentRequests[1]?.args).toMatchObject({
      conversationId: "conv_1",
      before: 10,
      limit: 25,
    });
    expect(sentRequests[2]?.args).toMatchObject({ conversationId: "conv_1", body: "On my way" });
    expect(sentRequests[3]?.args).toMatchObject({
      conversationId: "conv_1",
      body: "From stdin",
      messageId: "retry_1",
    });
    expect(sentRequests[5]?.args).toMatchObject({ conversationId: "conv_1", blocked: false });
  });

  it("forwards DOHC_RUN_ID so desktop refuses calls from dispatched agent runs", async () => {
    const request = vi.fn(async () => ({ ok: false, reason: "Refused during run." }));
    const res = await executeCli({
      argv: ["direct", "list"],
      cwd: "/outside",
      env: { DOHC_RUN_ID: "run_abc" },
      request,
    });
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({
        verb: "directList",
        args: expect.objectContaining({ runId: "run_abc" }),
      }),
    );
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toContain("Refused during run.");
  });

  it("strips ANSI escape sequences and control characters in plain text while preserving exact strings in --json (B6)", async () => {
    const rawName = "\u001b[31mEvil\u001b[0m\u0007Bob";
    const rawBody = "\u001b]8;;https://evil.test\u0007click\u001b]8;;\u0007 \u001b[2Jhi\u0000there";
    const hostileConversation = {
      conversationId: "conv_1",
      person: { personId: "bob", name: rawName, blocked: false },
      last: {
        seq: 1,
        messageId: "m1",
        authorId: "bob",
        authorName: rawName,
        body: rawBody,
        createdAtMs: 1000,
      },
      unread: 1,
    };
    const request = vi.fn(async (req: CliRequestWithoutToken) =>
      req.verb === "directList"
        ? { ok: true, viewerId: "ann", conversations: [hostileConversation] }
        : {
            ok: true,
            conversationId: "conv_1",
            messages: [hostileConversation.last],
            more: false,
          },
    );

    const plainList = await executeCli({
      argv: ["direct", "list"],
      cwd: "/outside",
      env: {},
      request,
    });
    expect(plainList.exitCode).toBe(0);
    expect(plainList.stdout).not.toContain("\u001b");
    expect(plainList.stdout).not.toContain("\u0007");
    expect(plainList.stdout).not.toContain("\u0000");
    expect(plainList.stdout).toContain("Evil Bob");
    expect(plainList.stdout).toContain("click hi there");

    const plainRead = await executeCli({
      argv: ["direct", "read", "conv_1"],
      cwd: "/outside",
      env: {},
      request,
    });
    expect(plainRead.exitCode).toBe(0);
    expect(plainRead.stdout).not.toContain("\u001b");
    expect(plainRead.stdout).not.toContain("\u0007");
    expect(plainRead.stdout).not.toContain("\u0000");
    expect(plainRead.stdout).toContain("#1 Evil Bob: click hi there");

    const jsonRead = await executeCli({
      argv: ["direct", "read", "conv_1", "--json"],
      cwd: "/outside",
      env: {},
      request,
    });
    expect(jsonRead.exitCode).toBe(0);
    expect(JSON.parse(jsonRead.stdout).messages[0]).toMatchObject({
      authorName: rawName,
      body: rawBody,
    });
  });

  it("hides the --before pagination hint when reading direct messages offline", async () => {
    const request = vi.fn(async () => ({
      ok: true,
      conversationId: "conv_1",
      messages: [
        {
          seq: 10,
          messageId: "m10",
          authorId: "bob",
          authorName: "Bob",
          body: "Saved offline",
          createdAtMs: 1000,
        },
      ],
      more: true,
      offline: true,
    }));
    const res = await executeCli({
      argv: ["direct", "read", "conv_1"],
      cwd: "/outside",
      env: {},
      request,
    });
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain("Offline (showing saved messages)");
    expect(res.stdout).not.toContain("--before");
  });

  it("supports repeatable --file on direct send (including empty body) and direct attachment --out", async () => {
    const sentRequests: CliRequestWithoutToken[] = [];
    const request = vi.fn(async (req: CliRequestWithoutToken) => {
      sentRequests.push(req);
      if (req.verb === "directSend") return { ok: true, conversationId: "conv_1", seq: 4 };
      if (req.verb === "directAttachment")
        return {
          ok: true,
          conversationId: "conv_1",
          attachmentId: "att_9",
          outPath: "/tmp/out.png",
          byteLength: 512,
          mimeType: "image/png",
        };
      throw new Error(`unexpected ${req.verb}`);
    });

    const sendFilesOnly = await executeCli({
      argv: ["direct", "send", "conv_1", "--file", "a.png", "--file", "b.pdf"],
      cwd: "/outside",
      env: {},
      request,
    });
    expect(sendFilesOnly.exitCode).toBe(0);
    expect(sentRequests[0]?.args).toMatchObject({
      conversationId: "conv_1",
      body: "",
      files: ["a.png", "b.pdf"],
    });

    const dl = await executeCli({
      argv: ["direct", "attachment", "conv_1", "att_9", "--out", "/tmp/out.png"],
      cwd: "/outside",
      env: {},
      request,
    });
    expect(dl.exitCode).toBe(0);
    expect(dl.stdout).toContain("Saved att_9 (512 bytes) to /tmp/out.png.");

    const tooMany = await executeCli({
      argv: [
        "direct",
        "send",
        "conv_1",
        ...Array.from({ length: 11 }, (_, i) => ["--file", `f${i}.txt`]).flat(),
      ],
      cwd: "/outside",
      env: {},
      request,
    });
    expect(tooMany.exitCode).toBe(1);
    expect(tooMany.stderr).toContain("at most 10");

    const combined = await executeCli({
      argv: ["direct", "send", "conv_1", "--file", "a.png", "--message-id", "retry_1"],
      cwd: "/outside",
      env: {},
      request,
    });
    expect(combined.exitCode).toBe(1);
    expect(combined.stderr).toMatch(/--message-id.*--file/i);
    expect(sentRequests).toHaveLength(2);
  });
});
