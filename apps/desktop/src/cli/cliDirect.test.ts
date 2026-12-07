import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CLI_PROTOCOL_VERSION, cliTransportResponseSchema } from "@dohc/cli/protocol";
import { DirectMessageError } from "../workspaces/directMessages";
import {
  handleCliRequestLine,
  readBoundedLocalAttachment,
  type CliDirectPort,
  type CliRegistryWorkspace,
  type CliServerOptions,
} from "./cliServer";

const token = "a".repeat(64);
const runSecret = "b".repeat(64);
const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dohc-cli-direct-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const conversation = {
  conversationId: "conv_1",
  person: { personId: "bob", name: "Bob", blocked: false },
  last: {
    seq: 2,
    messageId: "m2",
    authorId: "bob",
    authorName: "Bob",
    body: "Hello",
    createdAtMs: 2000,
  },
  unread: 1,
};

function makeHarness(
  overrides: {
    allowed?: boolean;
    anyAgentRun?: boolean;
    signedIn?: boolean;
    workspaces?: CliRegistryWorkspace[];
  } = {},
) {
  let allowed = overrides.allowed ?? true;
  let running = overrides.anyAgentRun ?? false;
  let signedIn = overrides.signedIn ?? true;

  const direct: CliDirectPort = {
    allowed: vi.fn(() => allowed),
    activeViewer: vi.fn(async () => {
      if (!signedIn)
        throw new DirectMessageError(
          "signed-out",
          "Sign in to your server to send direct messages.",
        );
      return { viewerId: "ann", scope: "c".repeat(64) };
    }),
    list: vi.fn(async () => {
      if (!signedIn)
        throw new DirectMessageError(
          "signed-out",
          "Sign in to your server to send direct messages.",
        );
      return { viewerId: "ann", conversations: [conversation] };
    }),
    history: vi.fn(async (_viewer, conversationId) => ({
      conversationId,
      messages: [conversation.last],
      more: false,
    })),
    send: vi.fn(async ({ conversationId }) => ({ conversationId, seq: 3 })),
    uploadAttachment: vi.fn(async (_viewer, input) => ({
      attachmentId: `att_${input.filename.replace(/[^A-Za-z0-9]/g, "_")}`,
      filename: input.filename,
      mimeType: input.mimeType ?? "application/octet-stream",
      byteLength: input.bytes.byteLength,
      sha256: "a".repeat(64),
      previewable: input.mimeType === "image/png",
    })),
    deleteStagedAttachment: vi.fn(async () => undefined),
    downloadAttachment: vi.fn(async () => ({
      bytes: new Uint8Array([1, 2, 3, 4]),
      mimeType: "application/pdf",
    })),
    read: vi.fn(async () => undefined),
    block: vi.fn(async () => undefined),
  };

  const options: CliServerOptions = {
    stateDir: "unused",
    listWorkspaces: vi.fn(() => overrides.workspaces ?? []),
    openWorkspace: vi.fn(async () => {
      throw new Error("direct verbs must not open a workspace");
    }),
    chatWrites: {} as CliServerOptions["chatWrites"],
    localUserDisplayName: () => "Ann",
    localPersonId: () => "ann",
    agentRunDepth: () => 0,
    dispatchedAgent: () => null,
    dispatchedRunId: () => null,
    dispatchedRunSecret: () => null,
    agentWriteRunId: () => null,
    agentRunWorkspace: () => undefined,
    connectedAgent: async () => null,
    updates: {
      anyAgentRun: vi.fn(() => running),
      check: vi.fn(async () => {
        throw new Error("unused");
      }),
      download: vi.fn(async () => {
        throw new Error("unused");
      }),
      install: vi.fn(async () => {
        throw new Error("unused");
      }),
    },
    direct,
  };

  const send = async (
    verb: string,
    args: Record<string, unknown>,
    envelope: Record<string, unknown> = {},
  ) => {
    const line = await handleCliRequestLine(
      JSON.stringify({ token, protocolVersion: CLI_PROTOCOL_VERSION, verb, args, ...envelope }),
      token,
      options,
    );
    return cliTransportResponseSchema.parse(JSON.parse(line) as unknown);
  };

  return {
    direct,
    options,
    send,
    setAllowed: (next: boolean) => {
      allowed = next;
    },
    setRunning: (next: boolean) => {
      running = next;
    },
    setSignedIn: (next: boolean) => {
      signedIn = next;
    },
  };
}

describe("CLI direct message verbs", () => {
  it("executes all five verbs outside any workspace when opted in, idle, and signed in", async () => {
    const h = makeHarness();
    const base = { cwd: "/outside/any/workspace", actor: "human" };

    expect(await h.send("directList", base)).toMatchObject({
      ok: true,
      result: { ok: true, viewerId: "ann", conversations: [conversation] },
    });
    expect(
      await h.send("directRead", { ...base, conversationId: "conv_1", before: 5, limit: 20 }),
    ).toMatchObject({
      ok: true,
      result: { ok: true, conversationId: "conv_1", messages: [conversation.last], more: false },
    });
    expect(
      await h.send("directSend", {
        ...base,
        conversationId: "conv_1",
        body: "Hi Bob",
        messageId: "msg_retry_1",
      }),
    ).toMatchObject({
      ok: true,
      result: { ok: true, conversationId: "conv_1", seq: 3 },
    });
    expect(
      await h.send("directMarkRead", { ...base, conversationId: "conv_1", seq: 2 }),
    ).toMatchObject({
      ok: true,
      result: { ok: true, conversationId: "conv_1", seq: 2 },
    });
    expect(
      await h.send("directBlock", { ...base, conversationId: "conv_1", blocked: true }),
    ).toMatchObject({
      ok: true,
      result: { ok: true, conversationId: "conv_1", blocked: true },
    });
    expect(h.options.openWorkspace).not.toHaveBeenCalled();
  });

  it("refuses every direct verb when Settings opt-in is off", async () => {
    const h = makeHarness({ allowed: false });
    const base = { cwd: "/outside", actor: "human" };
    for (const [verb, extra] of [
      ["directList", {}],
      ["directRead", { conversationId: "conv_1" }],
      ["directSend", { conversationId: "conv_1", body: "Hi" }],
      ["directMarkRead", { conversationId: "conv_1", seq: 1 }],
      ["directBlock", { conversationId: "conv_1", blocked: true }],
    ] as const) {
      const response = await h.send(verb, { ...base, ...extra });
      expect(response).toMatchObject({
        ok: true,
        result: { ok: false, reason: expect.stringMatching(/Settings › Agents/) },
      });
    }
    expect(h.direct.list).not.toHaveBeenCalled();
    expect(h.direct.send).not.toHaveBeenCalled();
  });

  it("refuses whenever any workspace agent run is active or request carries runSecret/runId", async () => {
    const h = makeHarness({ allowed: true });
    const base = { cwd: "/outside", actor: "agent" };

    h.setRunning(true);
    expect(await h.send("directList", base)).toMatchObject({
      ok: true,
      result: { ok: false, reason: expect.stringMatching(/agent run/i) },
    });

    h.setRunning(false);
    expect(await h.send("directList", base, { runSecret })).toMatchObject({
      ok: true,
      result: { ok: false, reason: expect.stringMatching(/agent run/i) },
    });
    expect(await h.send("directList", { ...base, runId: "run_1" })).toMatchObject({
      ok: true,
      result: { ok: false, reason: expect.stringMatching(/agent run/i) },
    });
    expect(h.direct.list).not.toHaveBeenCalled();
  });

  it("refuses from a received share folder or read-only shared workspace", async () => {
    const ownedRoot = await makeTempDir();
    const sharedDir = join(ownedRoot, "shared-with-me", "team");
    await mkdir(sharedDir, { recursive: true });
    const receivedRoot = await makeTempDir();

    const h = makeHarness({
      allowed: true,
      workspaces: [
        { workspaceId: "ws-owned", rootPath: ownedRoot, readOnly: false },
        { workspaceId: "ws-share", rootPath: receivedRoot, readOnly: true },
      ],
    });

    expect(await h.send("directList", { cwd: sharedDir, actor: "human" })).toMatchObject({
      ok: true,
      result: { ok: false, reason: expect.stringMatching(/shared|received share/i) },
    });
    expect(await h.send("directList", { cwd: receivedRoot, actor: "human" })).toMatchObject({
      ok: true,
      result: { ok: false, reason: expect.stringMatching(/shared|received share/i) },
    });
    // B2: --workspace pointing to an owned workspace must NOT bypass caller cwd inside shared-with-me.
    expect(
      await h.send("directList", { cwd: sharedDir, actor: "human" }, { workspaceId: "ws-owned" }),
    ).toMatchObject({
      ok: true,
      result: { ok: false, reason: expect.stringMatching(/shared|received share/i) },
    });
    expect(h.direct.list).not.toHaveBeenCalled();
  });

  it("rechecks anyAgentRun after awaiting settings opt-in and activeViewer lookup (B1/B5 TOCTOU)", async () => {
    const h = makeHarness({ allowed: true });
    let releaseAllowed!: (value: boolean) => void;
    h.direct.allowed = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          releaseAllowed = resolve;
        }),
    );
    const pendingList = h.send("directList", { cwd: "/outside", actor: "human" });
    await vi.waitFor(() => expect(releaseAllowed).toBeDefined());
    h.setRunning(true);
    releaseAllowed(true);
    expect(await pendingList).toMatchObject({
      ok: true,
      result: { ok: false, reason: expect.stringMatching(/agent run/i) },
    });
    expect(h.direct.list).not.toHaveBeenCalled();

    // Sol B5: also recheck after activeViewer() awaits disk I/O before executing read/write.
    h.setRunning(false);
    h.direct.allowed = vi.fn(() => true);
    let releaseViewer!: (viewer: { viewerId: string; scope: string }) => void;
    h.direct.activeViewer = vi.fn(
      () =>
        new Promise<{ viewerId: string; scope: string }>((resolve) => {
          releaseViewer = resolve;
        }),
    );
    const pendingRead = h.send("directRead", {
      cwd: "/outside",
      actor: "human",
      conversationId: "conv_1",
    });
    await vi.waitFor(() => expect(releaseViewer).toBeDefined());
    h.setRunning(true);
    releaseViewer({ viewerId: "ann", scope: "c".repeat(64) });
    expect(await pendingRead).toMatchObject({
      ok: true,
      result: { ok: false, reason: expect.stringMatching(/agent run/i) },
    });
    expect(h.direct.history).not.toHaveBeenCalled();
  });

  it("refuses when signed out", async () => {
    const h = makeHarness({ allowed: true, signedIn: false });
    expect(await h.send("directList", { cwd: "/outside", actor: "human" })).toMatchObject({
      ok: true,
      result: { ok: false, reason: expect.stringMatching(/Sign in/) },
    });
  });

  it("stages and sends local files via directSend and downloads attachments safely via directAttachment", async () => {
    const dir = await makeTempDir();
    const notePath = join(dir, "notes.txt");
    await writeFile(notePath, "hello attachment");
    const h = makeHarness({ allowed: true });

    const sent = await h.send("directSend", {
      cwd: dir,
      actor: "human",
      conversationId: "conv_1",
      body: "",
      files: ["notes.txt"],
    });
    expect(sent).toMatchObject({
      ok: true,
      result: { ok: true, conversationId: "conv_1", seq: 3 },
    });
    expect(h.direct.uploadAttachment).toHaveBeenCalledWith(
      { viewerId: "ann", scope: "c".repeat(64) },
      expect.objectContaining({ filename: "notes.txt", mimeType: "text/plain" }),
    );
    expect(h.direct.send).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: "conv_1",
        body: "",
        attachmentIds: ["att_notes_txt"],
      }),
    );

    const outPath = join(dir, "saved.pdf");
    const dl = await h.send("directAttachment", {
      cwd: dir,
      actor: "human",
      conversationId: "conv_1",
      attachmentId: "att_1",
      outPath: "saved.pdf",
    });
    expect(dl).toMatchObject({
      ok: true,
      result: {
        ok: true,
        conversationId: "conv_1",
        attachmentId: "att_1",
        outPath,
        byteLength: 4,
        mimeType: "application/pdf",
      },
    });
    expect(await readFile(outPath)).toEqual(Buffer.from([1, 2, 3, 4]));
  });

  it("refuses directAttachment symlink targets and enforces opt-in, active-run, and share gates", async () => {
    const dir = await makeTempDir();
    const realFile = join(dir, "real.txt");
    const linkFile = join(dir, "link.txt");
    await writeFile(realFile, "keep");
    let symlinkCreated = true;
    try {
      await symlink(realFile, linkFile);
    } catch {
      symlinkCreated = false;
    }

    const h = makeHarness({ allowed: true });
    if (symlinkCreated) {
      const symRes = await h.send("directAttachment", {
        cwd: dir,
        actor: "human",
        conversationId: "conv_1",
        attachmentId: "att_1",
        outPath: linkFile,
      });
      expect(symRes).toMatchObject({
        ok: true,
        result: { ok: false, reason: expect.stringMatching(/symlink/i) },
      });
      expect(await readFile(realFile, "utf8")).toBe("keep");
    }

    // Opt-in off
    h.setAllowed(false);
    expect(
      await h.send("directAttachment", {
        cwd: dir,
        actor: "human",
        conversationId: "conv_1",
        attachmentId: "att_1",
        outPath: join(dir, "blocked.bin"),
      }),
    ).toMatchObject({ ok: true, result: { ok: false } });

    // Active agent run
    h.setAllowed(true);
    h.setRunning(true);
    expect(
      await h.send("directAttachment", {
        cwd: dir,
        actor: "human",
        conversationId: "conv_1",
        attachmentId: "att_1",
        outPath: join(dir, "blocked2.bin"),
      }),
    ).toMatchObject({
      ok: true,
      result: { ok: false, reason: expect.stringMatching(/agent run/i) },
    });

    // Share context refused
    h.setRunning(false);
    const shareDir = join(dir, "received-share");
    await mkdir(shareDir, { recursive: true });
    const hShare = makeHarness({
      allowed: true,
      workspaces: [{ workspaceId: "ws-share", rootPath: shareDir, readOnly: true }],
    });
    expect(
      await hShare.send("directAttachment", {
        cwd: shareDir,
        actor: "human",
        conversationId: "conv_1",
        attachmentId: "att_1",
        outPath: join(dir, "blocked3.bin"),
      }),
    ).toMatchObject({
      ok: true,
      result: { ok: false, reason: expect.stringMatching(/shared|received share/i) },
    });
  });

  it("rejects --message-id with files, validates all files before uploading, cleans up staged uploads on upload/send failure, and bounds file reads", async () => {
    const dir = await makeTempDir();
    const file1 = join(dir, "one.txt");
    const file2 = join(dir, "two.txt");
    await writeFile(file1, "first");
    await writeFile(file2, "second");

    // 1. Combining messageId with files is refused before uploading anything.
    const h0 = makeHarness({ allowed: true });
    expect(
      await h0.send("directSend", {
        cwd: dir,
        actor: "human",
        conversationId: "conv_1",
        body: "",
        files: [file1],
        messageId: "retry_1",
      }),
    ).toMatchObject({ ok: false });
    expect(h0.direct.uploadAttachment).not.toHaveBeenCalled();

    // 2. Valid file #1 + missing file #2 uploads ZERO files.
    const h1 = makeHarness({ allowed: true });
    expect(
      await h1.send("directSend", {
        cwd: dir,
        actor: "human",
        conversationId: "conv_1",
        body: "",
        files: [file1, join(dir, "missing.txt")],
      }),
    ).toMatchObject({
      ok: true,
      result: { ok: false, reason: expect.stringMatching(/does not exist/i) },
    });
    expect(h1.direct.uploadAttachment).not.toHaveBeenCalled();

    // 3. Failure on upload #2 deletes staged ID #1.
    const h2 = makeHarness({ allowed: true });
    let count = 0;
    h2.direct.uploadAttachment = vi.fn(async (_viewer, input) => {
      count += 1;
      if (count === 2) throw new Error("relay busy");
      return {
        attachmentId: "att_first",
        filename: input.filename,
        mimeType: input.mimeType ?? "text/plain",
        byteLength: input.bytes.byteLength,
        sha256: "a".repeat(64),
        previewable: false,
      };
    });
    expect(
      await h2.send("directSend", {
        cwd: dir,
        actor: "human",
        conversationId: "conv_1",
        body: "",
        files: [file1, file2],
      }),
    ).toMatchObject({ ok: true, result: { ok: false } });
    expect(h2.direct.deleteStagedAttachment).toHaveBeenCalledWith(
      { viewerId: "ann", scope: "c".repeat(64) },
      "att_first",
    );

    // 4. Failure in direct.send deletes ALL staged IDs.
    const h3 = makeHarness({ allowed: true });
    h3.direct.send = vi.fn(async () => {
      throw new Error("send rejected");
    });
    expect(
      await h3.send("directSend", {
        cwd: dir,
        actor: "human",
        conversationId: "conv_1",
        body: "",
        files: [file1, file2],
      }),
    ).toMatchObject({ ok: true, result: { ok: false } });
    expect(h3.direct.deleteStagedAttachment).toHaveBeenCalledWith(
      { viewerId: "ann", scope: "c".repeat(64) },
      "att_one_txt",
    );
    expect(h3.direct.deleteStagedAttachment).toHaveBeenCalledWith(
      { viewerId: "ann", scope: "c".repeat(64) },
      "att_two_txt",
    );

    // 5. Single-handle bounded reader rejects oversized files cleanly without unbounded reads.
    const overPath = join(dir, "over.bin");
    await writeFile(overPath, Buffer.alloc(128, 7));
    expect(await readBoundedLocalAttachment(overPath, dir, 64)).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/exceeding the 64 byte limit/i),
    });
  });

  it("confines MCP direct attachment reads and downloads to the registered workspace and refuses secrets", async () => {
    const wsRoot = await makeTempDir();
    const outsideDir = await makeTempDir();
    const outsideFile = join(outsideDir, "outside.txt");
    await writeFile(outsideFile, "outside secret");
    await writeFile(join(wsRoot, "report.txt"), "workspace report");
    await writeFile(join(wsRoot, ".env"), "API_KEY=secret\n");
    await mkdir(join(wsRoot, "downloads"), { recursive: true });

    const h = makeHarness({
      allowed: true,
      workspaces: [{ workspaceId: "ws-1", rootPath: wsRoot, readOnly: false }],
    });

    // MCP allows valid workspace-relative reads and downloads inside the registered workspace.
    expect(
      await h.send(
        "directSend",
        {
          cwd: wsRoot,
          actor: "agent",
          conversationId: "conv_1",
          body: "",
          files: ["report.txt"],
        },
        { door: "mcp" },
      ),
    ).toMatchObject({ ok: true, result: { ok: true, conversationId: "conv_1", seq: 3 } });

    expect(
      await h.send(
        "directAttachment",
        {
          cwd: wsRoot,
          actor: "agent",
          conversationId: "conv_1",
          attachmentId: "att_1",
          outPath: "downloads/saved.pdf",
        },
        { door: "mcp" },
      ),
    ).toMatchObject({ ok: true, result: { ok: true, byteLength: 4 } });

    expect(h.direct.uploadAttachment).toHaveBeenCalledTimes(1);
    expect(h.direct.downloadAttachment).toHaveBeenCalledTimes(1);

    // MCP refuses absolute paths, parent traversal, secret files, internal .dohc paths, and live docs.
    for (const badFile of [outsideFile, "../outside.txt", ".env", ".dohc/config.json"]) {
      expect(
        await h.send(
          "directSend",
          {
            cwd: wsRoot,
            actor: "agent",
            conversationId: "conv_1",
            body: "",
            files: [badFile],
          },
          { door: "mcp" },
        ),
      ).toMatchObject({ ok: true, result: { ok: false } });
    }
    expect(h.direct.uploadAttachment).toHaveBeenCalledTimes(1);

    const outsideOut = join(outsideDir, "pwn.pdf");
    for (const badOut of [outsideOut, "../pwn.pdf", ".env", ".dohc/state.json", "doc.md"]) {
      expect(
        await h.send(
          "directAttachment",
          {
            cwd: wsRoot,
            actor: "agent",
            conversationId: "conv_1",
            attachmentId: "att_1",
            outPath: badOut,
          },
          { door: "mcp" },
        ),
      ).toMatchObject({ ok: true, result: { ok: false } });
    }
    expect(h.direct.downloadAttachment).toHaveBeenCalledTimes(1);

    // MCP refuses unregistered workspace cwd.
    expect(
      await h.send(
        "directAttachment",
        {
          cwd: outsideDir,
          actor: "agent",
          conversationId: "conv_1",
          attachmentId: "att_1",
          outPath: "saved.pdf",
        },
        { door: "mcp" },
      ),
    ).toMatchObject({
      ok: true,
      result: { ok: false, reason: expect.stringMatching(/registered dohc workspace/i) },
    });
    expect(h.direct.downloadAttachment).toHaveBeenCalledTimes(1);
  });
});
