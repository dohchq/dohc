import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { UPDATE_RESTART_ANSWER_MS } from "@dohc/workspace-contracts/desktop-update";
import {
  CLI_PROTOCOL_VERSION,
  cliRequestSchema,
  CLI_JSON_SCHEMA_VERSION,
  type CliRequestWithoutToken,
} from "./protocol";
import { executeCli } from "./index";

// buildCliRequest resolves the incoming cwd, and resolve() is drive-qualified on
// Windows ("/workspace" -> "C:\workspace"), so asserting a hard-coded POSIX
// literal only ever passed on POSIX hosts. The INPUTS below stay unresolved and
// only these EXPECTATIONS are resolved -- feeding an already-resolved path in
// would make the assertion pass even if the CLI stopped resolving at all.
const WORKSPACE = resolve("/workspace");
const PROJECT = resolve("/workspace/project");

const TOKEN = "a".repeat(64);
it("stops sync through main without a caller-supplied workspace or identity", async () => {
  const request = vi.fn(async () => ({
    ok: true,
    workspaceId: "workspace",
    workspaceSynced: false,
  }));
  const result = await executeCli({
    argv: ["sync", "stop", "--json", "--as-agent", "--agent", "Claude"],
    cwd: "/workspace",
    env: {},
    request,
  });
  expect(result.exitCode).toBe(0);
  expect(request).toHaveBeenCalledWith(
    expect.objectContaining({
      verb: "stopSync",
      args: { cwd: resolve("/workspace"), actor: "agent", agent: "Claude" },
    }),
  );
  expect(JSON.parse(result.stdout)).toMatchObject({ workspaceSynced: false });
  expect(
    (await executeCli({ argv: ["sync", "stop", "other-workspace"], env: {}, request })).exitCode,
  ).toBe(1);
});

it("lists live documents with each state and reason, and pages with the list's cursor", async () => {
  const live = {
    ok: true,
    nextCursor: "notes/old.md",
    documents: [
      {
        path: "plan.md",
        objectId: "object-plan",
        status: "ready",
        canResume: false,
        quarantine: "stopping",
        storedOn: "this-computer",
        incident: "release:a:0",
      },
      {
        path: "held.md",
        objectId: "object-held",
        status: "unavailable",
        reason: "conflict-parent-withheld",
        canResume: false,
      },
      {
        path: "long.md",
        objectId: "object-long",
        status: "unavailable",
        reason: "live-history-over-budget",
        canResume: true,
      },
      {
        path: "failing.md",
        objectId: "object-failing",
        status: "unavailable",
        reason: "live-start-failing",
        failure: { word: "engine-refused", since: "2026-11-13T01:00:00.000Z" },
        canResume: true,
      },
      {
        path: "old.md",
        objectId: "object-old",
        status: "retired",
        canResume: true,
        stopped: true,
        stopping: true,
      },
      {
        path: "ended.md",
        objectId: "object-ended",
        status: "retired",
        canResume: false,
        stopped: false,
      },
      {
        path: "start-failed.md",
        objectId: "object-start-failed",
        status: "unavailable",
        reason: "session-host-refused",
        canResume: true,
        record: {
          generation: 1,
          state: "off",
          reason: "start-failed",
          cause: "failing",
          since: "2026-11-13T01:00:00.000Z",
          changedBy: "server",
        },
      },
      {
        path: "renamed.md",
        objectId: "object-renamed",
        status: "retired",
        canResume: false,
        stopped: true,
        record: {
          generation: 1,
          state: "off",
          reason: "stopped",
          cause: null,
          since: "2026-11-13T01:00:00.000Z",
          changedBy: "person:owner",
        },
        movedTo: "notes/renamed.md",
      },
      {
        path: "behind.md",
        objectId: "object-behind",
        status: "ready",
        canResume: false,
        historyHeld: { since: "2026-11-13T01:00:00.000Z", limitBytes: 16_777_216 },
      },
    ],
  };
  const request = vi.fn<(request: CliRequestWithoutToken) => Promise<unknown>>(async () => live);
  expect(
    await executeCli({ argv: ["document", "live"], cwd: "/workspace", env: {}, request }),
  ).toEqual({
    exitCode: 0,
    stdout:
      [
        "plan.md · live · kept edits stopping",
        "held.md · can't resume",
        "long.md · history too long · can resume",
        "failing.md · can't start · server's reason engine-refused since 2026-11-13T01:00:00.000Z · can resume",
        "old.md · stopped · can resume · stopping on this computer",
        "ended.md · not live",
        "start-failed.md · can't start · can resume",
        "renamed.md · moved to notes/renamed.md",
        "behind.md · live · History behind since 2026-11-13T01:00:00.000Z",
        "More documents; use --cursor notes/old.md",
      ].join("\n") + "\n",
    stderr: "",
  });
  expect(
    (
      await executeCli({
        argv: ["document", "live", "--cursor", "notes/old.md"],
        cwd: "/workspace",
        env: {},
        request,
      })
    ).exitCode,
  ).toBe(0);
  expect(request.mock.calls.map(([sent]) => [sent.verb, sent.args])).toEqual([
    ["liveDocuments", { cwd: WORKSPACE, actor: "agent" }],
    ["liveDocuments", { cwd: WORKSPACE, actor: "agent", cursor: "notes/old.md" }],
  ]);
  expect(
    (await executeCli({ argv: ["document", "live", "extra"], env: {}, request })).exitCode,
  ).toBe(1);
  const refused = await executeCli({
    argv: ["document", "live", "--json"],
    env: {},
    request: async () => ({
      ok: false,
      reason:
        "Live documents can be listed, stopped, and resumed only in the original workspace. Open it to continue.",
    }),
  });
  expect(refused).toMatchObject({ exitCode: 1, stderr: "" });
  expect(JSON.parse(refused.stdout)).toMatchObject({ ok: false, reason: expect.any(String) });
});

it("says when live editing was already stopped or live", async () => {
  const request = vi.fn<(request: CliRequestWithoutToken) => Promise<unknown>>(async ({ verb }) =>
    verb === "liveStop"
      ? { ok: true, path: "plan.md", keptEdits: "none", already: true }
      : { ok: true, path: "plan.md", already: true },
  );
  expect(
    (
      await executeCli({
        argv: ["document", "stop", "plan.md"],
        cwd: "/workspace",
        env: {},
        request,
      })
    ).stdout,
  ).toBe("Live editing for plan.md was already stopped.\n");
  expect(
    (
      await executeCli({
        argv: ["document", "resume", "plan.md"],
        cwd: "/workspace",
        env: {},
        request,
      })
    ).stdout,
  ).toBe("plan.md was already live.\n");
});

it("says when a note whose file is gone only ended its pause", async () => {
  expect(
    (
      await executeCli({
        argv: ["document", "resume", "plan.md"],
        cwd: "/workspace",
        env: {},
        request: async () => ({ ok: true, path: "plan.md", ended: true }),
      })
    ).stdout,
  ).toBe(
    "plan.md was moved, deleted or replaced, so live editing stays off. Its pause has ended.\n",
  );
});

it("stops and resumes live editing with only the caller's path", async () => {
  const request = vi.fn<(request: CliRequestWithoutToken) => Promise<unknown>>(async ({ verb }) =>
    verb === "liveStop"
      ? { ok: true, path: "plan.md", keptEdits: "kept" }
      : { ok: true, path: "plan.md" },
  );
  expect(
    await executeCli({
      argv: ["document", "stop", "plan.md"],
      cwd: "/workspace",
      env: {},
      request,
    }),
  ).toEqual({
    exitCode: 0,
    stdout:
      "Stopped live editing for plan.md. dohc still keeps edits the server refused. Run kept-edits to check them.\n",
    stderr: "",
  });
  expect(
    (
      await executeCli({
        argv: ["document", "stop", "plan.md", "--object-id", "object-plan"],
        cwd: "/workspace",
        env: {},
        request,
      })
    ).exitCode,
  ).toBe(0);
  expect(
    await executeCli({
      argv: ["document", "resume", "plan.md"],
      cwd: "/workspace",
      env: {},
      request,
    }),
  ).toEqual({ exitCode: 0, stdout: "Resuming live editing for plan.md\n", stderr: "" });
  expect(request.mock.calls.map(([sent]) => [sent.verb, sent.args])).toEqual([
    ["liveStop", { cwd: WORKSPACE, actor: "agent", path: "plan.md" }],
    ["liveStop", { cwd: WORKSPACE, actor: "agent", path: "plan.md", objectId: "object-plan" }],
    ["liveResume", { cwd: WORKSPACE, actor: "agent", path: "plan.md" }],
  ]);
  expect(await executeCli({ argv: ["document", "stop"], env: {}, request })).toEqual({
    exitCode: 1,
    stdout: "",
    stderr: "dohc: document stop requires a path\n",
  });
  expect(
    (await executeCli({ argv: ["document", "resume", "plan.md", "extra"], env: {}, request }))
      .exitCode,
  ).toBe(1);
});

it("lists, saves, tries again and stops again kept edits with only the caller's path and incident", async () => {
  const kept = {
    ok: true,
    keptEdits: [
      {
        path: "plan.md",
        reason: "invalid-update",
        storedOn: "server",
        incident: "outbox:delivery:0",
        recovery: "paused",
      },
      {
        path: "note.md",
        reason: "restore-fenced",
        storedOn: "this-computer",
        incident: "old-1:delivery:0",
        recovery: "paused",
        saveOnly: true,
      },
      {
        path: "old.md",
        reason: "restore-fenced",
        storedOn: "server",
        incident: "earlier:0",
        recovery: "copied",
        earlier: true,
      },
    ],
    pendingShare: ["notes/waiting.md"],
    pendingShareWhileOpen: ["notes/new.md"],
  };
  const request = vi.fn<(request: CliRequestWithoutToken) => Promise<unknown>>(async ({ verb }) =>
    verb === "liveKeptEdits"
      ? kept
      : verb === "saveRecoveryCopy"
        ? {
            ok: true,
            copyPath: null,
            packagePath: ".dohc/local/live-recovery/plan (recovered).dohc-recovery.json",
            notInNote: 0,
            folder: ".dohc/local/live-recovery",
            storedOn: "server",
            keptEdits: "copied",
          }
        : verb === "stopAgain"
          ? { ok: true, path: "plan.md", keptEdits: "recovered" }
          : { ok: true, path: "plan.md" },
  );
  expect(
    await executeCli({ argv: ["document", "kept-edits"], cwd: "/workspace", env: {}, request }),
  ).toEqual({
    exitCode: 0,
    stdout:
      [
        "plan.md · server · paused · outbox:delivery:0",
        "note.md · this-computer · paused · saveOnly · old-1:delivery:0",
        "old.md · server · copied · earlier · earlier:0",
        "notes/waiting.md · pending share: the file holds older text",
        "notes/new.md · pending share: sent once its editor is left",
      ].join("\n") + "\n",
    stderr: "",
  });
  const json = await executeCli({
    argv: ["document", "kept-edits", "--json"],
    cwd: "/workspace",
    env: {},
    request: async () => kept,
  });
  expect(JSON.parse(json.stdout)).toMatchObject({
    ok: true,
    pendingShare: ["notes/waiting.md"],
    pendingShareWhileOpen: ["notes/new.md"],
  });
  expect(
    await executeCli({
      argv: ["document", "save-recovery-copy", "plan.md"],
      cwd: "/workspace",
      env: {},
      request,
    }),
  ).toEqual({
    exitCode: 0,
    stdout:
      "Saved .dohc/local/live-recovery/plan (recovered).dohc-recovery.json on this computer\ndohc could not make a readable copy.\n",
    stderr: "",
  });
  expect(
    (
      await executeCli({
        argv: ["document", "save-recovery-copy", "plan.md", "outbox:delivery:0"],
        cwd: "/workspace",
        env: {},
        request,
      })
    ).exitCode,
  ).toBe(0);
  expect(
    await executeCli({
      argv: ["document", "retry-kept-edits", "plan.md", "outbox:delivery:0"],
      cwd: "/workspace",
      env: {},
      request,
    }),
  ).toEqual({ exitCode: 0, stdout: "Trying again for plan.md\n", stderr: "" });
  expect(
    await executeCli({
      argv: ["document", "stop-again", "plan.md", "release:a:0"],
      cwd: "/workspace",
      env: {},
      request,
    }),
  ).toEqual({
    exitCode: 0,
    stdout: "Stopped live editing for plan.md. dohc wrote your kept edits into the file.\n",
    stderr: "",
  });
  expect(request.mock.calls.map(([sent]) => [sent.verb, sent.args])).toEqual([
    ["liveKeptEdits", { cwd: WORKSPACE, actor: "agent" }],
    ["saveRecoveryCopy", { cwd: WORKSPACE, actor: "agent", path: "plan.md" }],
    [
      "saveRecoveryCopy",
      { cwd: WORKSPACE, actor: "agent", path: "plan.md", incident: "outbox:delivery:0" },
    ],
    [
      "retryKeptEdits",
      { cwd: WORKSPACE, actor: "agent", path: "plan.md", incident: "outbox:delivery:0" },
    ],
    ["stopAgain", { cwd: WORKSPACE, actor: "agent", path: "plan.md", incident: "release:a:0" }],
  ]);
  expect(
    (
      await executeCli({
        argv: ["document", "save-recovery-copy", "plan.md", "outbox:delivery:0", "extra"],
        env: {},
        request,
      })
    ).exitCode,
  ).toBe(1);
  expect(
    await executeCli({ argv: ["document", "retry-kept-edits", "plan.md"], env: {}, request }),
  ).toEqual({
    exitCode: 1,
    stdout: "",
    stderr: "dohc: retry-kept-edits requires a path and an incident\n",
  });
  expect(
    await executeCli({ argv: ["document", "stop-again", "plan.md"], env: {}, request }),
  ).toEqual({
    exitCode: 1,
    stdout: "",
    stderr: "dohc: stop-again requires a path and an incident\n",
  });
  const refused = (json: boolean) =>
    executeCli({
      argv: ["document", "save-recovery-copy", "plan.md", ...(json ? ["--json"] : [])],
      env: {},
      request: async () => ({ ok: false, reason: "dohc has no kept edits for this file." }),
    });
  expect(await refused(false)).toEqual({
    exitCode: 1,
    stdout: "",
    stderr: "dohc has no kept edits for this file.\n",
  });
  const printed = await refused(true);
  expect(printed).toMatchObject({ exitCode: 1, stderr: "" });
  expect(JSON.parse(printed.stdout)).toEqual({
    schemaVersion: 3,
    ok: false,
    reason: "dohc has no kept edits for this file.",
  });
});

it("lists Button inspection states and confirmations through the desktop socket", async () => {
  const result = {
    ok: true,
    buttons: [
      {
        field: "Send",
        state: {
          kind: "ready",
          automationId: "collection:Billing#send",
          irreversible: [{ name: "destination/send", label: "Send" }],
        },
      },
      { field: "Later", state: { kind: "unchecked", reason: "Host unavailable" } },
    ],
  };
  const request = vi.fn(async () => result);
  const printed = await executeCli({
    argv: ["automation", "buttons", "Billing", "--table", "Invoices", "--json"],
    env: {},
    request,
  });
  expect(printed.exitCode).toBe(0);
  expect(JSON.parse(printed.stdout)).toMatchObject(result);
  expect(request).toHaveBeenCalledWith(
    expect.objectContaining({
      verb: "automationButtons",
      args: expect.objectContaining({ collectionPath: "Billing", table: "Invoices" }),
    }),
  );
  const refused = await executeCli({
    argv: ["automation", "buttons", "Billing"],
    env: {},
    request: async () => ({ ok: false, reason: "Collection unavailable" }),
  });
  expect(refused).toEqual({ exitCode: 1, stdout: "", stderr: "dohc: Collection unavailable\n" });
});
const cleanupDirs: string[] = [];

afterEach(async () => {
  await Promise.all(cleanupDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempStateDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dohc-cli-index-test-"));
  cleanupDirs.push(dir);
  await writeFile(join(dir, "dohc-cli-token"), `${TOKEN}\n`, { mode: 0o600 });
  return dir;
}

const group = {
  id: "ch_general",
  name: "General",
  slug: "general",
  kind: "group" as const,
};

describe("executeCli", () => {
  it("prints stable JSON with a schemaVersion field", async () => {
    const result = await executeCli({
      argv: ["chat", "groups", "--json"],
      cwd: "/workspace",
      env: {},
      request: async () => ({ groups: [{ ...group, channelWireId: "wire" }] }),
    });
    expect(result).toEqual({
      exitCode: 0,
      stderr: "",
      stdout: `${JSON.stringify({ schemaVersion: 3, groups: [{ ...group, channelWireId: "wire" }] }, null, 2)}\n`,
    });
  });

  it("prints only thread ids for grep -l JSON output", async () => {
    const result = await executeCli({
      argv: ["chat", "grep", "needle", "-l", "--json"],
      cwd: "/workspace",
      env: {},
      request: async () => ({ threadIds: ["th_one", "th_two"] }),
    });
    expect(result).toEqual({
      exitCode: 0,
      stderr: "",
      stdout: `${JSON.stringify(
        {
          schemaVersion: 3,
          threadIds: ["th_one", "th_two"],
        },
        null,
        2,
      )}\n`,
    });
  });

  it("preserves multiline Markdown from stdin and sends agent attribution", async () => {
    const requests: CliRequestWithoutToken[] = [];
    const report =
      '# Updated "Kyoto"\n\n- Added November packing.\n- It\'s ready. `$HOME` and $(whoami) stay literal.\n';
    const result = await executeCli({
      argv: ["chat", "reply", "th_8f", "--as-agent", "-"],
      cwd: "/workspace/project",
      env: { DOHC_RUN_ID: "run_ambient" },
      readStdin: async () => report,
      request: async (request) => {
        requests.push(request);
        return { threadId: "th_8f2k1c", messageId: "msg_new" };
      },
    });
    expect(requests).toEqual([
      {
        protocolVersion: CLI_PROTOCOL_VERSION,
        verb: "reply",
        args: {
          cwd: PROJECT,
          actor: "agent",
          runId: "run_ambient",
          thread: "th_8f",
          attachments: [],
          needsDecision: false,
          body: report,
        },
      },
    ]);
    expect(result.stdout).toBe("replied th_8f2k1c msg_new\n");
  });

  // The server refuses a run's retry outside the run's own workspace, so the
  // run's id goes with it, and a refusal exits with its reason.
  it("sends the run's id with chat retry and exits on a refusal", async () => {
    const requests: CliRequestWithoutToken[] = [];
    const answers = [
      { ok: true, status: "queued", threadId: "th_8f" },
      { ok: false, reason: "No agent request in this conversation has stopped." },
    ];
    const retry = () =>
      executeCli({
        argv: ["chat", "retry", "th_8f", "--as-agent"],
        cwd: "/workspace/project",
        env: { DOHC_RUN_ID: "run_ambient" },
        request: async (request) => {
          requests.push(request);
          return answers.shift();
        },
      });
    expect(await retry()).toMatchObject({ exitCode: 0 });
    expect(await retry()).toMatchObject({
      exitCode: 1,
      stderr: expect.stringContaining("No agent request in this conversation has stopped."),
    });
    expect(requests[0]).toEqual({
      protocolVersion: CLI_PROTOCOL_VERSION,
      verb: "chatRetry",
      args: { cwd: PROJECT, actor: "agent", runId: "run_ambient", thread: "th_8f" },
    });
  });

  // --workspace names the workspace on the request, never in a verb's args,
  // which the socket parses strictly.
  it.each([
    [["chat", "retry", "th_8f"], "chatRetry", { thread: "th_8f" }],
    [["links", "edges"], "linksEdges", {}],
  ] as const)("keeps --workspace out of the args of %j", async (argv, verb, fields) => {
    const requests: CliRequestWithoutToken[] = [];
    await executeCli({
      argv: [...argv, "--workspace", "ws-1"],
      cwd: "/workspace/project",
      env: {},
      request: async (request) => {
        requests.push(request);
        return { ok: false, reason: "Stopped here." };
      },
    });
    expect(requests).toEqual([
      {
        protocolVersion: CLI_PROTOCOL_VERSION,
        verb,
        workspaceId: "ws-1",
        args: { cwd: PROJECT, actor: "human", ...fields },
      },
    ]);
    expect(cliRequestSchema.safeParse({ token: "a".repeat(64), ...requests[0] }).success).toBe(
      true,
    );
  });

  it("prints each connection by name, and says when a received share keeps none", async () => {
    const run = (result: unknown) =>
      executeCli({
        argv: ["links", "connections"],
        cwd: "/workspace",
        env: {},
        request: async () => result,
      });
    const graph = {
      scope: "workspace",
      nodes: [
        { id: "app:apps/board", kind: "app", path: "apps/board", title: "Board", entryPath: null },
        {
          id: "collection:Tasks",
          kind: "document-collection",
          path: "Tasks",
          title: "Tasks",
          recordCount: 0,
        },
      ],
      edges: [
        {
          source: "app:apps/board",
          target: "collection:Tasks",
          kind: "app-uses-data",
          approval: "requested",
        },
      ],
      records: [],
      complete: false,
      mountsCovered: true,
    };
    expect((await run(graph)).stdout).toBe(
      "Board → Tasks · app-uses-data · requested\nMore connections exist than fit in one answer.\n",
    );
    expect(
      (await run({ ...graph, scope: "share-omitted", nodes: [], edges: [], complete: true }))
        .stdout,
    ).toBe("Connections are kept only in the original workspace. Open it to continue.\n");
  });

  it("names the agent with --agent on a post and a reply, and refuses a name with a slash", async () => {
    const request = vi.fn<(request: CliRequestWithoutToken) => Promise<unknown>>(async () => ({
      threadId: "th_1",
      messageId: "msg_1",
    }));
    await executeCli({
      argv: ["chat", "post", "general", "--as-agent", "--agent", "Scout", "done"],
      cwd: "/workspace",
      env: {},
      request,
    });
    await executeCli({
      argv: ["chat", "reply", "th_8f", "--as-agent", "--agent", "Scout", "done"],
      cwd: "/workspace",
      env: {},
      request,
    });
    expect(request.mock.calls.map(([sent]) => [sent.verb, sent.args])).toEqual([
      [
        "post",
        expect.objectContaining({ actor: "agent", group: "general", body: "done", agent: "Scout" }),
      ],
      [
        "reply",
        expect.objectContaining({ actor: "agent", thread: "th_8f", body: "done", agent: "Scout" }),
      ],
    ]);
    const refused = await executeCli({
      argv: ["chat", "reply", "th_8f", "--as-agent", "--agent", "auto/run", "done"],
      cwd: "/workspace",
      env: {},
      request,
    });
    expect(refused.exitCode).not.toBe(0);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["post", ["chat", "post", "general", "-"]],
    ["reply", ["chat", "reply", "th_8f", "-"]],
  ] as const)("rejects empty stdin for %s", async (_verb, argv) => {
    const request = vi.fn();
    const result = await executeCli({
      argv,
      cwd: "/workspace",
      env: {},
      readStdin: async () => " \n\t ",
      request,
    });

    expect(result).toEqual({
      exitCode: 1,
      stdout: "",
      stderr: "dohc: stdin body is empty\n",
    });
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    [undefined, 30_000],
    [1_234, 1_234],
  ] as const)("uses the configured response timeout %s", async (timeoutMs, expectedTimeoutMs) => {
    const stateDir = await tempStateDir();
    const transport = vi.fn(async () => ({
      protocolVersion: CLI_PROTOCOL_VERSION,
      ok: true,
      result: { groups: [] },
    }));
    const result = await executeCli({
      argv: ["chat", "groups"],
      cwd: "/workspace",
      env: {},
      client: {
        stateDir,
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        transport,
        // `transport` is mocked, so no socket is opened; state the platform the
        // test exercises rather than inheriting the host's endpoint layout.
        platform: "linux",
      },
    });

    expect(result.exitCode).toBe(0);
    expect(transport).toHaveBeenCalledWith(
      join(stateDir, "dohc-cli.sock"),
      expect.any(String),
      expectedTimeoutMs,
    );
  });

  it.each([undefined, 1234])(
    "waits up to 90 seconds for Undo, preserving an explicit timeout (%s)",
    async (timeoutMs) => {
      const stateDir = await tempStateDir();
      const transport = vi.fn(async () => ({
        protocolVersion: CLI_PROTOCOL_VERSION,
        ok: true,
        result: {
          ok: true,
          tracked: { state: "restored", momentCount: 1 },
          restored: [],
          remaining: [],
        },
      }));
      const result = await executeCli({
        argv: ["history", "undo", "dohc-operation:11111111-1111-4111-8111-111111111111"],
        env: {},
        client: {
          stateDir,
          transport,
          platform: "linux",
          ...(timeoutMs === undefined ? {} : { timeoutMs }),
        },
      });
      expect(result.exitCode).toBe(0);
      expect(transport).toHaveBeenCalledWith(
        join(stateDir, "dohc-cli.sock"),
        expect.any(String),
        timeoutMs ?? 90_000,
      );
    },
  );

  // The desktop gives each relay request up to 120 s and finishes it after the CLI stops waiting.
  it.each([
    {
      argv: ["share", "trip-board"],
      result: { publicationId: "a".repeat(64), slug: "trip-board" },
    },
    { argv: ["fork", "a".repeat(64), "trip-copy"], result: { personalApp: "trip-copy" } },
  ])("waits until the desktop answers member-apps $argv.0", async ({ argv, result }) => {
    const stateDir = await tempStateDir();
    const transport = vi.fn(async () => ({
      protocolVersion: CLI_PROTOCOL_VERSION,
      ok: true,
      result: { ok: true, ...result },
    }));
    const run = await executeCli({
      argv: ["member-apps", ...argv],
      env: {},
      client: { stateDir, transport, platform: "linux" },
    });
    expect(run).toMatchObject({ stderr: "", exitCode: 0 });
    expect(transport).toHaveBeenCalledWith(
      join(stateDir, "dohc-cli.sock"),
      expect.any(String),
      undefined,
    );
  });

  it("waits for a recovery copy the server takes longer than 30 seconds to prepare", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const stateDir = await tempStateDir();
      // As the socket's deadline would: the reply comes after 40 seconds, unless the deadline is shorter.
      const transport = vi.fn(
        (_path: string, _body: string, timeoutMs: number | undefined) =>
          new Promise<unknown>((resolve, reject) => {
            if (timeoutMs !== undefined && timeoutMs < 40_000)
              setTimeout(() => reject(new Error("desktop app did not respond")), timeoutMs);
            setTimeout(
              () =>
                resolve({
                  protocolVersion: CLI_PROTOCOL_VERSION,
                  ok: true,
                  result: {
                    ok: true,
                    copyPath: null,
                    packagePath: ".dohc/local/live-recovery/plan (recovered).dohc-recovery.json",
                    notInNote: 0,
                    folder: ".dohc/local/live-recovery",
                    storedOn: "server",
                    keptEdits: "copied",
                  },
                }),
              40_000,
            );
          }),
      );
      const pending = executeCli({
        argv: ["document", "save-recovery-copy", "plan.md"],
        cwd: "/workspace",
        env: {},
        client: { stateDir, transport, platform: "linux" },
      });
      await vi.waitFor(() => expect(transport).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(40_000);
      expect((await pending).exitCode).toBe(0);
      expect(transport).toHaveBeenCalledWith(
        join(stateDir, "dohc-cli.sock"),
        expect.any(String),
        420_000,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("prints the update's versions, waits for a restart's answer, and fails a refused restart", async () => {
    const stateDir = await tempStateDir();
    const state = {
      status: "ready",
      message: "Update 1.2.4 is ready. Restart dohc to install it.",
      currentVersion: "1.2.3",
      channel: "nightly",
      version: "1.2.4",
    };
    const results: Record<string, unknown> = {
      updateCheck: { ok: true, checked: true, state },
      updateRestart: {
        ok: false,
        cancelled: true,
        reason: "A dohc window kept dohc open to protect unsaved work.",
        state,
      },
    };
    const transport = vi.fn(async (_path: string, body: string, _timeoutMs?: number) => ({
      protocolVersion: CLI_PROTOCOL_VERSION,
      ok: true,
      result: results[(JSON.parse(body) as { verb: string }).verb],
    }));
    const run = (verb: string) =>
      executeCli({
        argv: ["update", verb],
        cwd: "/anywhere",
        env: {},
        client: { stateDir, transport, platform: "linux" },
      });
    expect(await run("check")).toEqual({
      exitCode: 0,
      stdout:
        "This is dohc 1.2.3 on the nightly channel.\nUpdate 1.2.4 is ready. Restart dohc to install it.\n",
      stderr: "",
    });
    expect(transport).toHaveBeenLastCalledWith(expect.any(String), expect.any(String), 90_000);
    const restart = await run("restart");
    expect(restart.exitCode).toBe(1);
    expect(restart.stderr).toContain("kept dohc open");
    expect(transport).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.any(String),
      UPDATE_RESTART_ANSWER_MS + 30_000,
    );
  });

  it("passes the ambient run id through every chat write request only", async () => {
    const requests: CliRequestWithoutToken[] = [];
    const request = async (value: CliRequestWithoutToken): Promise<unknown> => {
      requests.push(value);
      if (value.verb === "post") {
        return { group, threadId: "th_new", messageId: "msg_post", title: "Run report" };
      }
      if (value.verb === "react") {
        return {
          threadId: "th_new",
          messageId: "msg_post",
          emoji: "+1",
          state: "added" as const,
        };
      }
      return { groups: [{ ...group, channelWireId: "wire" }] };
    };
    const common = {
      cwd: "/workspace",
      env: { DOHC_RUN_ID: "run_env" },
      request,
    };

    await executeCli({
      ...common,
      argv: ["chat", "post", "general", "--title", "Run report", "done"],
    });
    await executeCli({
      ...common,
      argv: ["chat", "react", "msg_post", "+1", "--as-agent"],
    });
    await executeCli({
      ...common,
      argv: ["chat", "groups"],
    });

    expect(requests.map((value) => ({ verb: value.verb, args: value.args }))).toEqual([
      {
        verb: "post",
        args: {
          cwd: WORKSPACE,
          actor: "human",
          runId: "run_env",
          group: "general",
          title: "Run report",
          attachments: [],
          needsDecision: false,
          body: "done",
        },
      },
      {
        verb: "react",
        args: {
          cwd: WORKSPACE,
          actor: "agent",
          runId: "run_env",
          message: "msg_post",
          emoji: "+1",
        },
      },
      {
        verb: "groups",
        args: { cwd: WORKSPACE, actor: "human" },
      },
    ]);
  });

  it("sends show --peek without consuming read state", async () => {
    const request = vi.fn(async () => ({
      dispatch: { paused: "budget", lastRun: null },
      thread: {
        id: "th_one",
        title: "One",
        group,
        commentCount: 0,
        openDecisionCount: 0,
      },
      messages: [
        {
          id: "msg_one",
          author: { kind: "human" as const, displayName: "Sam" },
          body: "Hello",
          createdAtMs: 1,
          attachments: [],
        },
      ],
    }));
    const result = await executeCli({
      argv: ["chat", "show", "th_o", "--peek"],
      cwd: "/workspace",
      env: {},
      request,
    });
    expect(request).toHaveBeenCalledWith({
      protocolVersion: CLI_PROTOCOL_VERSION,
      verb: "show",
      args: { cwd: WORKSPACE, actor: "human", target: "th_o", peek: true },
    });
    expect(result.stdout).toContain("msg_one");
    expect(result.stdout).toContain('dispatch: {"paused":"budget","lastRun":null}');
    const json = await executeCli({
      argv: ["chat", "show", "th_o", "--peek", "--json"],
      cwd: "/workspace",
      env: {},
      request,
    });
    expect(JSON.parse(json.stdout)).toMatchObject({
      dispatch: { paused: "budget", lastRun: null },
    });
  });

  it("lists one file's history and prints the text one change left", async () => {
    const change = {
      id: "moment-2",
      recordedAtMs: Date.UTC(2026, 8, 25, 12),
      source: "workspace-engine" as const,
      operation: "write" as const,
      path: "notes/plan.md",
      versionId: "main",
      authors: [{ kind: "agent" as const, agentId: "claude", onBehalfOf: "user:ice" }],
      fileCount: 1 as const,
    };
    const list = vi.fn(async () => ({
      changes: [change],
      count: 1,
      totalAvailable: 3,
      hasMore: true,
      cursorMs: change.recordedAtMs,
    }));
    const listed = await executeCli({
      argv: ["history", "list", "plan.md", "--limit", "1"],
      cwd: "/workspace/notes",
      env: {},
      request: list,
    });
    expect(list).toHaveBeenCalledWith({
      protocolVersion: CLI_PROTOCOL_VERSION,
      verb: "moments",
      args: { cwd: resolve("/workspace/notes"), actor: "human", limit: 1, path: "plan.md" },
    });
    expect(listed).toEqual({
      exitCode: 0,
      stderr: "",
      stdout:
        "moment-2 · 2026-09-25T12:00:00.000Z · write · notes/plan.md · agent claude\n2 more; raise --limit to list them\n",
    });

    const detail = {
      ok: true as const,
      change: {
        ...change,
        files: [{ path: "notes/plan.md", operation: "write" as const }],
        before: { path: "notes/plan.md", text: "# Plan\n" },
        after: { path: "notes/plan.md", text: "# Plan\n\nShip Friday.\n" },
      },
    };
    const show = vi.fn(async () => detail);
    expect(
      await executeCli({
        argv: ["history", "show", "moment-2"],
        cwd: "/workspace",
        env: {},
        request: show,
      }),
    ).toEqual({
      exitCode: 0,
      stderr: "",
      stdout: "# Plan\n\nShip Friday.\n",
    });
    expect(show).toHaveBeenCalledWith({
      protocolVersion: CLI_PROTOCOL_VERSION,
      verb: "moment",
      args: { cwd: WORKSPACE, actor: "human", id: "moment-2" },
    });
    expect(
      (
        await executeCli({
          argv: ["history", "show", "moment-2", "--before"],
          env: {},
          request: show,
        })
      ).stdout,
    ).toBe("# Plan\n");

    // Text prints byte for byte, so a redirect reproduces a file with no final newline.
    const bare = {
      ...detail,
      change: { ...detail.change, after: { path: "notes/plan.md", text: "abc" } },
    };
    expect(
      (
        await executeCli({
          argv: ["history", "show", "moment-2"],
          env: {},
          request: async () => bare,
        })
      ).stdout,
    ).toBe("abc");

    const created = { ...detail, change: { ...detail.change, before: null } };
    expect(
      await executeCli({
        argv: ["history", "show", "moment-2", "--before"],
        env: {},
        request: async () => created,
      }),
    ).toEqual({
      exitCode: 1,
      stdout: "",
      stderr: "dohc: moment-2 created notes/plan.md; it has no text before it\n",
    });
    expect(
      await executeCli({
        argv: ["history", "show", "moment-9"],
        env: {},
        request: async () => ({ ok: false, reason: "change not found: moment-9" }),
      }),
    ).toEqual({
      exitCode: 1,
      stdout: "",
      stderr: "dohc: change not found: moment-9\n",
    });
    const hidden = {
      ok: false,
      status: "policy-unreadable",
      unreadable: [".dohc/visibility.toml"],
      reason: "History is hidden because dohc can't read .dohc/visibility.toml",
    };
    const listHidden = (argv: string[]) =>
      executeCli({ argv, env: {}, request: async () => hidden });
    expect(await listHidden(["history", "list"])).toEqual({
      exitCode: 1,
      stdout: "",
      stderr: "dohc: History is hidden because dohc can't read .dohc/visibility.toml\n",
    });
    const json = await listHidden(["history", "list", "--json"]);
    expect(json).toMatchObject({ exitCode: 1, stderr: "" });
    expect(JSON.parse(json.stdout)).toEqual({ schemaVersion: 3, ...hidden });
  });

  it("lists an automation's runs and shows what one run's steps changed", async () => {
    const run = {
      run: "atc_1",
      state: "failed" as const,
      error: "The record is open elsewhere.",
      createdAtMs: Date.UTC(2026, 8, 27, 9),
      updatedAtMs: Date.UTC(2026, 8, 27, 9),
      trigger: {
        kind: "changed" as const,
        recordId: "rec_1",
        by: "agent" as const,
        sharedAuthor: null,
        depth: 1,
      },
      definitionChanged: false,
      neverStarted: false,
      chainStopped: false,
      undone: false,
    };
    const list = vi.fn(async () => ({ ok: true, runs: [{ ...run, changes: 1 }], next: null }));
    const linked = {
      ...run,
      trigger: {
        ...run.trigger,
        by: null,
        depth: 0,
        sharedAuthor: {
          kind: "link" as const,
          grantId: "grant-link",
          grantGeneration: 2,
          principalId: "holder-1",
        },
      },
    };
    expect(
      (
        await executeCli({
          argv: ["automation", "runs", "tasks", "stamp"],
          cwd: "/workspace",
          env: {},
          request: async () => ({ ok: true, runs: [{ ...linked, changes: 0 }], next: null }),
        })
      ).stdout,
    ).toBe(
      "atc_1 · 2026-09-27T09:00:00.000Z · failed · record changed · record rec_1 · through Edit link grant-link · 0 changes · The record is open elsewhere.\n",
    );
    expect(
      await executeCli({
        argv: ["automation", "runs", "tasks", "stamp"],
        cwd: "/workspace",
        env: {},
        request: list,
      }),
    ).toEqual({
      exitCode: 0,
      stderr: "",
      stdout:
        "atc_1 · 2026-09-27T09:00:00.000Z · failed · record changed · record rec_1 · by agent · depth 1 · 1 change · The record is open elsewhere.\n",
    });
    // A run that could not start says so, as the panel offers it no Try again.
    const unclaimed = {
      ...run,
      error:
        "This change was too large for dohc to start automations for every record. Change fewer records at a time.",
      neverStarted: true,
    };
    const unstarted = vi.fn(async () => ({
      ok: true,
      runs: [{ ...unclaimed, changes: 0 }],
      next: null,
    }));
    expect(
      (
        await executeCli({
          argv: ["automation", "runs", "tasks", "stamp"],
          cwd: "/workspace",
          env: {},
          request: unstarted,
        })
      ).stdout,
    ).toContain(" · never started · ");
    expect(list).toHaveBeenCalledWith({
      protocolVersion: CLI_PROTOCOL_VERSION,
      verb: "automationRuns",
      args: { cwd: WORKSPACE, actor: "human", collectionPath: "tasks", automation: "stamp" },
    });
    const paged = vi.fn(async () => ({
      ok: true,
      runs: [{ ...run, changes: 1 }],
      next: "1:atc_1",
    }));
    const older = await executeCli({
      argv: ["automation", "runs", "tasks", "stamp", "--page", "2:atc_2"],
      cwd: "/workspace",
      env: {},
      request: paged,
    });
    expect(older.stdout.trimEnd().split("\n").at(-1)).toBe("Older runs: --page 1:atc_1");
    expect(paged).toHaveBeenCalledWith(
      expect.objectContaining({ args: expect.objectContaining({ page: "2:atc_2" }) }),
    );

    const steps = [
      {
        step: 1,
        changes: [
          {
            kind: "field",
            recordId: "rec_1",
            path: "tasks/one.md",
            field: "Done",
            before: null,
            after: "2026-09-27",
          },
        ],
      },
      { step: 3, changes: [{ kind: "message", messageId: "message-1", name: "Team" }] },
      {
        step: 4,
        changes: [
          {
            kind: "dataset-action",
            rules: { datasetId: "ds_1", revision: 2, revisionSha256: "a".repeat(64) },
            operationId: "op_send",
            tableId: "tbl_invoices",
            name: "Send invoice",
            revision: 3,
          },
        ],
      },
    ];
    const show = vi.fn(async () => ({
      ok: true,
      run: { ...run, steps, failedStep: 3, startsOver: false },
    }));
    expect(
      (
        await executeCli({
          argv: ["automation", "run", "tasks", "stamp", "atc_1"],
          cwd: "/workspace",
          env: {},
          request: show,
        })
      ).stdout,
    ).toBe(
      [
        "atc_1 · 2026-09-27T09:00:00.000Z · failed",
        "trigger: record changed · record rec_1 · by agent · depth 1",
        "error: The record is open elsewhere.",
        "step 3 failed",
        "Try again resumes at step 3.",
        "step 1:",
        '  set Done on tasks/one.md: null -> "2026-09-27"',
        "step 3:",
        "  posted to Team · message-1",
        "step 4:",
        "  ran Send invoice in table tbl_invoices",
        "",
      ].join("\n"),
    );
    expect(
      JSON.parse(
        (
          await executeCli({
            argv: ["automation", "run", "tasks", "stamp", "atc_1", "--json"],
            env: {},
            request: show,
          })
        ).stdout,
      ),
    ).toEqual({
      schemaVersion: 3,
      ok: true,
      run: { ...run, steps, failedStep: 3, startsOver: false },
    });
    const changed = async () => ({
      ok: true,
      run: { ...run, definitionChanged: true, steps, failedStep: 3, startsOver: true },
    });
    const changedText = (
      await executeCli({
        argv: ["automation", "run", "tasks", "stamp", "atc_1"],
        env: {},
        request: changed,
      })
    ).stdout;
    expect(changedText).toContain(
      "step 3 failed\nTry again starts over from step 1 and needs --start-over.\n",
    );
    expect(changedText).not.toContain("resumes");
    expect(
      await executeCli({ argv: ["automation", "run", "tasks", "stamp"], env: {}, request: show }),
    ).toEqual({
      exitCode: 1,
      stdout: "",
      stderr: "dohc: automation run requires a run id\n",
    });
  });

  it("shows which server run changes a shared file did not accept, and applies one", async () => {
    const change = {
      kind: "field" as const,
      recordId: "rec_1",
      path: "tasks/one.md",
      field: "Done",
      before: null,
      after: "yes",
    };
    const server = async () => ({
      ok: true,
      run: {
        run: "atc_1",
        state: "done" as const,
        error: null,
        createdAtMs: Date.UTC(2026, 8, 27, 9),
        updatedAtMs: Date.UTC(2026, 8, 27, 9),
        trigger: {
          kind: "changed" as const,
          recordId: "rec_1",
          by: "human" as const,
          sharedAuthor: null,
          depth: 0,
        },
        definitionChanged: false,
        neverStarted: false,
        chainStopped: false,
        undone: false,
        server: true as const,
        changes: [
          { ...change, after: "no", state: "not-accepted" as const },
          { ...change, state: "not-accepted" as const },
          { ...change, field: "Note", state: "not-accepted" as const, applied: "settled" as const },
          { ...change, field: "Due", state: "pending" as const },
        ],
      },
    });
    expect(
      (
        await executeCli({
          argv: ["automation", "run", "tasks", "stamp", "atc_1", "--server"],
          env: {},
          request: server,
        })
      ).stdout.split("\n"),
    ).toEqual([
      "atc_1 · 2026-09-27T09:00:00.000Z · done",
      "trigger: record changed · record rec_1 · by human",
      'set Done on tasks/one.md: null -> "no" · the shared file did not accept it',
      'set Done on tasks/one.md: null -> "yes" · the shared file did not accept it · record rec_1',
      'set Note on tasks/one.md: null -> "yes" · applied again',
      'set Due on tasks/one.md: null -> "yes" · waiting for the shared host',
      "",
    ]);

    const apply = vi.fn(async () => ({
      ok: true,
      status: "applied",
      recordPath: "tasks/one.md",
      field: "Done",
      shared: "pending",
    }));
    expect(
      await executeCli({
        argv: ["automation", "apply", "tasks", "stamp", "atc_1", "rec_1", "Done"],
        cwd: "/workspace",
        env: {},
        request: apply,
      }),
    ).toEqual({
      exitCode: 0,
      stderr: "",
      stdout: "Applied Done to tasks/one.md. The shared host has not accepted it yet.\n",
    });
    expect(apply).toHaveBeenCalledWith({
      protocolVersion: CLI_PROTOCOL_VERSION,
      verb: "automationApply",
      args: {
        cwd: WORKSPACE,
        actor: "human",
        path: "tasks",
        automation: "stamp",
        run: "atc_1",
        recordId: "rec_1",
        field: "Done",
      },
    });
    expect(
      await executeCli({
        argv: ["automation", "apply", "tasks", "stamp", "atc_1", "rec_1"],
        env: {},
        request: apply,
      }),
    ).toMatchObject({ exitCode: 1, stdout: "" });
  });

  it("presses a button, prints the run it started, and exits with the actions to confirm", async () => {
    const send = vi.fn(async (request: CliRequestWithoutToken) =>
      request.verb === "automationPress" && request.args.confirm.includes("sendInvoice")
        ? {
            ok: true,
            run: "atc_1",
            outcome: null,
            error: null,
            waiting: "Waiting to check who can edit this Collection.",
          }
        : {
            ok: false,
            reason:
              'This press runs actions dohc cannot undo: "Send invoice" (--confirm sendInvoice). Confirm each by name to run them.',
            confirm: [{ name: "sendInvoice", label: "Send invoice" }],
          },
    );
    expect(
      await executeCli({
        argv: ["automation", "press", "Billing", "Send", "12"],
        env: {},
        request: send,
      }),
    ).toEqual({
      exitCode: 1,
      stdout: "",
      stderr:
        'dohc: This press runs actions dohc cannot undo: "Send invoice" (--confirm sendInvoice). Confirm each by name to run them.\n',
    });
    expect(
      await executeCli({
        argv: [
          "automation",
          "press",
          "Billing",
          "Send",
          "12",
          "--table",
          "Invoices",
          "--confirm",
          "sendInvoice",
          "--request-id",
          "press-1",
        ],
        cwd: "/workspace",
        env: {},
        request: send,
      }),
    ).toEqual({
      exitCode: 0,
      stderr: "",
      stdout: "started run atc_1\nWaiting to check who can edit this Collection.\n",
    });
    expect(send).toHaveBeenLastCalledWith({
      protocolVersion: CLI_PROTOCOL_VERSION,
      verb: "automationPress",
      args: {
        cwd: WORKSPACE,
        actor: "human",
        collectionPath: "Billing",
        field: "Send",
        record: "12",
        table: "Invoices",
        confirm: ["sendInvoice"],
        requestId: "press-1",
      },
    });
    const ended = async () => ({
      ok: true,
      run: "atc_1",
      outcome: "failed",
      error: "Paid is not a field.",
      waiting: null,
    });
    expect(
      (
        await executeCli({
          argv: ["automation", "press", "Billing", "Send", "12"],
          env: {},
          request: ended,
        })
      ).stdout,
    ).toBe("run atc_1 failed: Paid is not a field.\n");
    const relayed = async () => ({ ok: true, relayed: true });
    expect(
      (
        await executeCli({
          argv: ["automation", "press", "Trip", "Book", "rec_1"],
          env: {},
          request: relayed,
        })
      ).stdout,
    ).toBe("sent to the owner's computer, which runs it\n");
    const record = vi.fn(send);
    await executeCli({
      argv: ["automation", "press", "Billing", "Send", "12", "--confirm", "--json"],
      env: {},
      request: record,
    });
    expect(record).toHaveBeenLastCalledWith(
      expect.objectContaining({ args: expect.objectContaining({ confirm: ["--json"] }) }),
    );
    expect(
      await executeCli({
        argv: ["automation", "press", "Billing", "Send"],
        env: {},
        request: send,
      }),
    ).toEqual({
      exitCode: 1,
      stdout: "",
      stderr: "dohc: automation press requires a Collection, a button, and a record\n",
    });
  });

  it("tries a run again, and exits with the reason it refused", async () => {
    const send = vi.fn(async (request: CliRequestWithoutToken) =>
      request.verb === "automationRetry" && request.args.startOver
        ? { ok: true, status: "queued" }
        : {
            ok: false,
            status: "definition-changed",
            repeatsMessages: false,
            reason:
              "This automation changed since the run failed. To do that, try again with --start-over, or startOver: true.",
          },
    );
    expect(
      await executeCli({
        argv: ["automation", "retry", "tasks", "stamp", "atc_1"],
        env: {},
        request: send,
      }),
    ).toEqual({
      exitCode: 1,
      stdout: "",
      stderr:
        "dohc: This automation changed since the run failed. To do that, try again with --start-over, or startOver: true.\n",
    });
    expect(
      await executeCli({
        argv: ["automation", "retry", "tasks", "stamp", "atc_1", "--start-over"],
        cwd: "/workspace",
        env: {},
        request: send,
      }),
    ).toEqual({
      exitCode: 0,
      stderr: "",
      stdout: "queued\n",
    });
    expect(send).toHaveBeenLastCalledWith({
      protocolVersion: CLI_PROTOCOL_VERSION,
      verb: "automationRetry",
      args: {
        cwd: WORKSPACE,
        actor: "human",
        collectionPath: "tasks",
        automation: "stamp",
        run: "atc_1",
        startOver: true,
      },
    });

    const elsewhere = async () => ({
      ok: false,
      reason:
        "Only the computer this run failed on can try it again. The notice names that computer.",
      notice: {
        title: 'Automation "Stamp" failed',
        body: "The record is open elsewhere. It ran on Laptop.",
      },
    });
    expect(
      (
        await executeCli({
          argv: ["automation", "retry", "tasks", "stamp", "atc_1"],
          env: {},
          request: elsewhere,
        })
      ).stderr,
    ).toBe(
      'dohc: Only the computer this run failed on can try it again. The notice names that computer. Automation "Stamp" failed: The record is open elsewhere. It ran on Laptop.\n',
    );
  });

  it("refuses a history list limit past the desktop's bound before sending", async () => {
    const send = vi.fn();
    expect(
      await executeCli({ argv: ["history", "list", "--limit", "501"], env: {}, request: send }),
    ).toEqual({
      exitCode: 1,
      stdout: "",
      stderr: "dohc: --limit accepts at most 500\n",
    });
    expect(send).not.toHaveBeenCalled();
  });

  it("forwards --path-prefix on history list and refuses combining it with a file path", async () => {
    const send = vi.fn(async () => ({
      changes: [],
      count: 0,
      totalAvailable: 0,
      hasMore: false,
      cursorMs: 0,
    }));
    const ok = await executeCli({
      argv: ["history", "list", "--path-prefix", "apps/island", "--limit", "10"],
      env: {},
      request: send,
    });
    expect(ok.exitCode).toBe(0);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        verb: "moments",
        args: expect.objectContaining({ pathPrefix: "apps/island", limit: 10 }),
      }),
    );

    send.mockClear();
    expect(
      await executeCli({
        argv: ["history", "list", "notes.md", "--path-prefix", "apps/island"],
        env: {},
        request: send,
      }),
    ).toEqual({
      exitCode: 1,
      stdout: "",
      stderr: "dohc: pass either a file path or --path-prefix, not both\n",
    });
    expect(
      await executeCli({
        argv: ["history", "list", "--path-prefix", ""],
        env: {},
        request: send,
      }),
    ).toEqual({
      exitCode: 1,
      stdout: "",
      stderr: "dohc: --path-prefix must not be empty\n",
    });
    expect(send).not.toHaveBeenCalled();
  });

  it("returns exactly one stderr line and exit 1", async () => {
    const result = await executeCli({
      argv: ["chat", "groups"],
      env: {},
      request: async () => {
        throw new Error("dohc: not inside a dohc workspace\nextra detail");
      },
    });
    expect(result).toEqual({
      exitCode: 1,
      stdout: "",
      stderr: "dohc: not inside a dohc workspace extra detail\n",
    });
    expect(result.stderr.trimEnd().split("\n")).toHaveLength(1);
  });

  it("hides response validation details", async () => {
    const result = await executeCli({
      argv: ["chat", "groups"],
      env: {},
      request: async () => ({ groups: [{ id: 7 }] }),
    });
    expect(result.stderr).toBe("dohc: desktop app returned an invalid response\n");
  });

  it("refuses malformed desktop transport results without exposing validation details", async () => {
    const stateDir = await tempStateDir();
    const result = await executeCli({
      argv: ["chat", "groups"],
      env: {},
      client: {
        stateDir,
        platform: "linux",
        transport: async () => ({
          protocolVersion: CLI_PROTOCOL_VERSION,
          ok: true,
          result: { groups: [{ id: 7 }] },
        }),
      },
    });
    expect(result).toEqual({
      exitCode: 1,
      stdout: "",
      stderr: "dohc: desktop app returned an invalid response\n",
    });
  });
});

it.each([
  [
    "accessObject",
    [
      "access",
      "object",
      JSON.stringify({ kind: "path", path: "Notes/a.md", versionId: null }),
      "--json",
    ],
  ],
  ["accessSharing", ["access", "sharing", "received", "--json"]],
] as const)("prints the unknown reason for %s", async (verb, argv) => {
  const request = vi.fn(async () => ({
    ref: null,
    rows: [],
    visibility: "unknown",
    freshness: "unknown",
    checkedAtMs: null,
    unknownReason: "other-account",
    nextCursor: null,
    coverage: { kind: "unavailable", complete: false, observation: "interval" },
  }));
  const result = await executeCli({ argv: [...argv], env: {}, request });
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout)).toHaveProperty("unknownReason", "other-account");
  expect(request).toHaveBeenCalledWith(expect.objectContaining({ verb }));
});

it("prints an absent incoming subject as JSON null", async () => {
  const result = await executeCli({
    argv: ["links", "in", JSON.stringify({ path: "missing.md" }), "--json"],
    cwd: "/tmp/links",
    env: {},
    request: async () => null,
  });
  expect(result).toEqual({ exitCode: 0, stdout: "null\n", stderr: "" });
});

it("adds schemaVersion to incoming JSON and keeps an absent subject null", async () => {
  const page = {
    versionId: "main",
    subject: { path: "target.md", objectId: "target" },
    entries: [],
    unchecked: ["large.md"],
    complete: false,
    indexBuilding: false,
    mountsCovered: false,
    nextCursor: null,
  };
  const argv = ["links", "in", JSON.stringify({ path: "target.md" }), "--json"];
  const result = await executeCli({ argv, env: {}, request: async () => page });
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({ schemaVersion: CLI_JSON_SCHEMA_VERSION, ...page });
  expect(await executeCli({ argv, env: {}, request: async () => null })).toEqual({
    exitCode: 0,
    stdout: "null\n",
    stderr: "",
  });
});

it.each([false, true])("requests Sharing refresh with JSON output %s", async (json) => {
  const request = vi.fn(async () => ({ status: "paced" }));
  const result = await executeCli({
    argv: ["access", "refresh", ...(json ? ["--json"] : [])],
    cwd: WORKSPACE,
    env: {},
    request,
  });
  expect(request).toHaveBeenCalledExactlyOnceWith({
    protocolVersion: CLI_PROTOCOL_VERSION,
    verb: "accessRefresh",
    args: { cwd: WORKSPACE, actor: "human" },
  });
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual(
    json ? { schemaVersion: CLI_JSON_SCHEMA_VERSION, status: "paced" } : { status: "paced" },
  );
});

it("supports --restore-batch on agent-run-plan and undo-agent-run and prints Restore batch correlationId", async () => {
  const planRequest = vi.fn(async () => ({
    agentRunId: "restore-agent-run-abc",
    agentName: null,
    planToken: "tok-batch",
    truncated: false,
    scannedChanges: 2,
    restorable: [
      {
        objectId: "obj-1",
        path: "notes/recreated.md",
        earliestMomentId: "r-1",
        latestMomentId: "r-1",
        momentCount: 1,
        action: "delete",
      },
    ],
    skipped: [],
  }));
  const planOut = await executeCli({
    argv: ["history", "agent-run-plan", "restore-agent-run-abc", "--restore-batch"],
    cwd: WORKSPACE,
    env: {},
    request: planRequest,
  });
  expect(planOut.exitCode).toBe(0);
  expect(planRequest).toHaveBeenCalledWith({
    protocolVersion: CLI_PROTOCOL_VERSION,
    verb: "planUndoAgentRun",
    args: {
      cwd: WORKSPACE,
      actor: "human",
      agentRunId: "restore-agent-run-abc",
      kind: "restore-batch",
    },
  });
  expect(planOut.stdout).toContain("remove restored file");
  expect(planOut.stdout).toContain("Plan token: tok-batch");

  const undoRequest = vi.fn(async () => ({
    ok: true,
    agentRunId: "restore-agent-run-abc",
    correlationId: "reverse-agent-run-undo-xyz",
    truncated: false,
    restored: [{ path: "notes/recreated.md", restored: "deleted", restoredMomentId: "r-2" }],
    skipped: [],
    failed: [],
  }));
  const undoOut = await executeCli({
    argv: ["history", "undo-agent-run", "restore-agent-run-abc", "tok-batch", "--restore-batch"],
    cwd: WORKSPACE,
    env: {},
    request: undoRequest,
  });
  expect(undoOut.exitCode).toBe(0);
  expect(undoRequest).toHaveBeenCalledWith({
    protocolVersion: CLI_PROTOCOL_VERSION,
    verb: "undoAgentRun",
    args: {
      cwd: WORKSPACE,
      actor: "agent",
      agentRunId: "restore-agent-run-abc",
      planToken: "tok-batch",
      kind: "restore-batch",
    },
  });
  expect(undoOut.stdout).toContain("Restore batch: reverse-agent-run-undo-xyz");
});
