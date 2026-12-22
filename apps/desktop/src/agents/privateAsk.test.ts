import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createTestScratch } from "../workspaces/testTemp";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { cliRequestSchema, CLI_PROTOCOL_VERSION } from "@dohc/cli/protocol";
import { createPrivateAsks, type AskSelection } from "./privateAsk";
import type { RunnerSpawnOptions } from "./chatRunnerProcess";
import type { Agent } from "../settings/userSettings";

const source = {
  workspaceId: "home",
  canvasFolder: "canvas-" + crypto.randomUUID(),
  origin: { kind: "message" as const, threadId: "one", messageId: "two" },
};
afterEach(() => vi.unstubAllEnvs());
function fixture(tool: "claude" | "codex" = "claude") {
  vi.stubEnv("CLAUDE_CONFIG_DIR", process.cwd());
  const agent: Agent = {
    id: "one",
    name: "Sam",
    enabled: true,
    hue: "olive",
    changesFiles: true,
    timeoutMinutes: 5,
    launch: { tool, executable: process.execPath, arguments: ["--model=custom"] },
  };
  const session = new AbortController();
  const context = {
    operation: { signal: new AbortController().signal, session, assertCurrent: () => {} },
    event: null,
  };
  const selected: AskSelection = {
    identity: "account",
    preview: "Quote",
    evidence: "> Quote",
    access: "owner",
    targets: [{ path: "Library/trip.md" }],
    assertCurrent: () => {},
    refresh: vi.fn(async () => {}),
  };
  const start = Promise.withResolvers<RunnerSpawnOptions>();
  const stdout = new PassThrough();
  let exited = false;
  const listeners: Array<(code: number | null, signal: null) => void> = [];
  const finish = (text: string) => {
    stdout.end(text);
    exited = true;
    for (const fn of listeners) fn(0, null);
  };
  const stop = vi.fn(() => queueMicrotask(() => finish("late")));
  const spawn = vi.fn((_command: string, _args: string[], options: RunnerSpawnOptions) => {
    start.resolve(options);
    return {
      pid: 123,
      stdout,
      hasExited: () => exited,
      onExit: (fn: (code: number | null, signal: null) => void) => {
        listeners.push(fn);
      },
      onError: () => {},
      stop,
    };
  });
  const requests = createPrivateAsks({
    runner: {
      killProcessGroup: () => {
        if (!exited) stop();
      },
      stateDir: () => process.cwd(),
      appRoot: () => process.cwd(),
      isPackaged: () => false,
      spawnRunner: spawn,
      codexConfigFiles: () => ({ requirements: [], config: [], managedPreferences: [] }),
      runCodexCheck: async () => JSON.stringify([{ name: "dohc-run", enabled: true }]),
    },
    paused: () => false,
    version: async () => "2.1.348",
    agents: async () => [agent],
    draftAccount: () => selected.identity,
    select: async () => selected,
    report: vi.fn(),
  });
  const input = {
    ...source,
    requestId: crypto.randomUUID(),
    question: "Question",
    agentId: "one",
    allowEdits: false,
  };
  const prepare = () => requests.handlers.preparePrivateAsk(source, context);
  const ask = async (revision?: string) =>
    requests.handlers.askPrivately(
      { ...input, revision: revision ?? (await prepare()).revision },
      context,
    );
  return {
    start: start.promise,
    agent,
    context,
    requests,
    selected,
    spawn,
    stop,
    finish,
    prepare,
    ask,
    input,
    session,
  };
}

it("returns the writable Room at Comment and refuses a replaced grant before launch", async () => {
  const run = fixture();
  run.selected.access = "comment";
  run.selected.writableRoomShareId = "chat-grant";
  const draft = await run.prepare();
  expect(draft.writableRoomShareId).toBe("chat-grant");
  expect(draft.canEdit).toBe(false);
  run.selected.identity = "regranted";
  await expect(run.ask(draft.revision)).rejects.toThrow("changed");
  expect(run.spawn).not.toHaveBeenCalled();
});

it.each(["claude", "codex"] as const)(
  "gets one private %s answer with no conversation history",
  async (tool) => {
    const run = fixture(tool);
    const { revision } = await run.prepare();
    expect(run.spawn).not.toHaveBeenCalled();
    const answer = run.ask(revision);
    const { cwd, env, input } = await run.start;
    expect(readdirSync(cwd)).toEqual([]);
    expect(input).toContain("> Quote");
    expect(input).toContain("Question");
    expect(run.spawn.mock.calls[0]![1]).toContain("--model=custom");
    const caller = run.requests.caller(env.DOHC_RUN_SECRET!)!;
    const request = (path: string) =>
      cliRequestSchema.parse({
        token: "a".repeat(64),
        protocolVersion: CLI_PROTOCOL_VERSION,
        verb: "documentRead",
        args: { actor: "agent", cwd, path },
      });
    await expect(caller.check(request("Library/trip.md"))).resolves.toBeUndefined();
    await expect(caller.check(request("other.md"))).rejects.toThrow("outside");
    run.finish(
      tool === "claude"
        ? "Private"
        : JSON.stringify({
            type: "item.completed",
            item: { type: "agent_message", text: "Private" },
          }),
    );
    await expect(answer).resolves.toEqual({ answer: "Private" });
    expect(() => caller.assertCurrent()).toThrow("ended");
    expect(run.requests.caller(env.DOHC_RUN_SECRET!)).toBeUndefined();
    expect(existsSync(cwd)).toBe(false);
  },
);

it.each([false, true])(
  "applies this question's edit permission (%s) to pages and pinned list operations",
  async (allowEdits) => {
    const run = fixture();
    const read = crypto.randomUUID(),
      edit = crypto.randomUUID();
    const list = {
      name: "Stock",
      path: "Stock/dataset.json",
      datasetId: crypto.randomUUID(),
      tableId: crypto.randomUUID(),
      revision: 1,
      revisionSha256: "f".repeat(64),
      reads: [read],
      edits: [edit],
    };
    run.selected.targets.push(list);
    const draft = await run.prepare();
    expect(draft.canEdit).toBe(true);
    expect(draft.work).toEqual([
      { kind: "page", name: "Library/trip.md", canEdit: true },
      { kind: "list", name: "Stock", canEdit: true },
    ]);
    list.name = "Supplies";
    await expect(run.ask(draft.revision)).rejects.toThrow("changed");
    run.input.allowEdits = allowEdits;
    const answer = run.ask();
    const { env, cwd } = await run.start;
    const caller = run.requests.caller(env.DOHC_RUN_SECRET!)!;
    const other = crypto.randomUUID();
    const description = {
      datasetPath: list.path,
      datasetPaths: ["unrelated/dataset.json"],
      datasetId: list.datasetId,
      name: list.name,
      revision: list.revision,
      revisionSha256: list.revisionSha256,
      tables: [list.tableId, other].map((tableId) => ({ tableId, name: tableId, fields: [] })),
      operations: [read, edit, crypto.randomUUID()].map((operationId, index) => ({
        operationId,
        tableId: index === 2 ? other : list.tableId,
        kind: index === 1 ? ("edit" as const) : ("read" as const),
        readOnly: index !== 1,
        access: "helper" as const,
        label: operationId,
        name: operationId,
        fieldIds: [],
      })),
    };
    const visible = caller.project(description);
    expect(visible.tables.map((t) => t.tableId)).toEqual([list.tableId]);
    expect(visible.operations.map((op) => op.operationId)).toEqual(
      allowEdits ? [read, edit] : [read],
    );
    expect(visible.datasetPaths).toBeUndefined();
    expect(() => caller.project({ ...description, revision: 2 })).toThrow("list changed");
    const invoke = (operationId: string, revision = 1) =>
      caller.check(
        cliRequestSchema.parse({
          token: "a".repeat(64),
          protocolVersion: CLI_PROTOCOL_VERSION,
          verb: "dataset",
          args: {
            actor: "agent",
            cwd,
            request: {
              action: "invoke",
              workspaceId: "home",
              datasetPath: list.path,
              revision,
              revisionSha256: list.revisionSha256,
              operationId,
              input: {},
              idempotencyKey: "test",
            },
          },
        }),
      );
    const pageEdit = () =>
      caller.check(
        cliRequestSchema.parse({
          token: "a".repeat(64),
          protocolVersion: CLI_PROTOCOL_VERSION,
          verb: "documentEdit",
          args: { actor: "agent", cwd, path: "Library/trip.md", replacement: "changed" },
        }),
      );
    await expect(invoke(read)).resolves.toBeUndefined();
    await expect(invoke(read, 2)).rejects.toThrow("outside");
    await expect(invoke(crypto.randomUUID())).rejects.toThrow("outside");
    for (const action of [pageEdit, () => invoke(edit)]) {
      if (allowEdits) await expect(action()).resolves.toBeUndefined();
      else await expect(action()).rejects.toThrow("outside");
    }
    run.finish("Private");
    await expect(answer).resolves.toEqual({ answer: "Private" });
  },
);

it("requires fresh approval when access or the agent name changes", async () => {
  const run = fixture();
  const first = await run.prepare();
  run.agent.name = "Another";
  await expect(run.ask(first.revision)).rejects.toThrow("changed");
  const second = await run.prepare();
  run.selected.access = "view";
  await expect(run.ask(second.revision)).rejects.toThrow("changed");
  const draft = await run.prepare();
  expect(draft.canEdit).toBe(false);
  expect(draft.work).toEqual([{ kind: "page", name: "Library/trip.md", canEdit: false }]);
  run.input.allowEdits = true;
  await expect(run.ask()).rejects.toThrow("cannot edit");
  expect(run.spawn).not.toHaveBeenCalled();
});

it("refuses changed evidence, switched account and unsupported agent flags before starting", async () => {
  const run = fixture();
  const { revision } = await run.prepare();
  run.selected.identity = "another";
  await expect(run.ask(revision)).rejects.toThrow("changed");
  const current = await run.prepare();
  run.selected.evidence = "> Replaced";
  await expect(run.ask(current.revision)).rejects.toThrow("changed");
  run.agent.launch = { tool: "codex", executable: process.execPath, arguments: ["--profile", "a"] };
  expect((await run.prepare()).agents[0]?.reason).toContain("flags");
  await expect(run.ask()).rejects.toThrow("flags");
  expect(run.spawn).not.toHaveBeenCalled();
});

it.each(["stop", "switch", "revoked", "disabled", "quit"])(
  "discards a late answer on %s",
  async (action) => {
    const run = fixture();
    const result = expect(run.ask()).rejects.toThrow();
    const { env } = await run.start;
    if (action === "switch") run.session.abort();
    else if (action === "quit") await run.requests.cancelAll(true);
    else if (action === "stop") await run.requests.handlers.stopPrivateAsk(run.input, run.context);
    else {
      if (action === "disabled") run.agent.enabled = false;
      else
        run.selected.refresh = async () => {
          throw Error("Access ended");
        };
      const caller = run.requests.caller(env.DOHC_RUN_SECRET!)!;
      await expect(
        caller.check(
          cliRequestSchema.parse({
            token: "a".repeat(64),
            protocolVersion: CLI_PROTOCOL_VERSION,
            verb: "documentRead",
            args: { actor: "agent", cwd: "/", path: "Library/trip.md" },
          }),
        ),
      ).rejects.toThrow(action === "disabled" ? "agent changed" : "Access ended");
    }
    await result;
    expect(run.stop).toHaveBeenCalled();
    expect(run.requests.active()).toBe(false);
  },
);

it("explains an incompatible Claude provider before send and refuses a changed configuration", async () => {
  const run = fixture();
  const dir = await createTestScratch("dohc-ask-settings-");
  vi.stubEnv("CLAUDE_CONFIG_DIR", dir);
  const initial = await run.prepare();
  expect(initial.agents[0]?.reason).toBeUndefined();
  writeFileSync(
    join(dir, "settings.json"),
    JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://example.invalid" } }),
  );
  expect.soft((await run.prepare()).agents[0]?.reason).toContain("provider configuration");
  await expect(run.ask(initial.revision)).rejects.toThrow("provider configuration");
  expect(run.spawn).not.toHaveBeenCalled();
});

it("keeps the same draft for a changed canvas but binds the send to the current selection", async () => {
  const run = fixture();
  const first = await run.prepare();
  run.selected.targets = [];
  const changed = await run.prepare();
  expect(changed.draftKey).toBeTruthy();
  expect(changed.draftKey).toBe(first.draftKey);
  expect(changed.revision).not.toBe(first.revision);
  run.selected.identity = "bob";
  expect((await run.prepare()).draftKey).not.toBe(first.draftKey);
});
