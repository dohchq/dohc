import { describe, expect, it, vi } from "vitest";
import { isWatchCommand, parseCliArguments } from "./args";
import { executeCli } from "./index";
import {
  CLI_JSON_SCHEMA_VERSION,
  CLI_PROTOCOL_VERSION,
  cliRequestSchema,
  type CliRequestWithoutToken,
} from "./protocol";

const message = {
  threadId: "th_1",
  messageId: "msg_1",
  group: { kind: "group", id: "group", name: "General", slug: "general" },
  author: { kind: "human", displayName: "Sam" },
  createdAtMs: 1,
  text: "@agent please check",
};

describe("chat watch", () => {
  it("names the agent you run on every request, as an agent", async () => {
    expect(
      parseCliArguments(["chat", "post", "general", "--agent-id", "terminal", "Done"], {}),
    ).toMatchObject({ actor: "agent", agentId: "terminal", verb: "post" });
    expect(parseCliArguments(["chat", "post", "general", "Done"], {})).not.toHaveProperty(
      "agentId",
    );
    expect(() => parseCliArguments(["chat", "watch", "--agent-id", "Terminal"], {})).toThrow(
      "--agent-id requires an agent's id from Settings › Agents",
    );
    expect(() => parseCliArguments(["chat", "watch", "--agent-id"], {})).toThrow(
      "--agent-id requires a value",
    );
    expect(parseCliArguments(["chat", "grep", "--", "--agent-id"], {})).toMatchObject({
      pattern: "--agent-id",
    });
    const secret = "c".repeat(64);
    expect(
      parseCliArguments(
        ["chat", "watch", "--once", "--agent-id", "terminal", "--agent-secret", secret],
        {},
      ),
    ).toMatchObject({ agentId: "terminal", agentSecret: secret });
    expect(() =>
      parseCliArguments(["chat", "watch", "--agent-id", "terminal", "--agent-secret", secret], {}),
    ).toThrow("A watch keeps running, so set DOHC_AGENT_SECRET instead of --agent-secret");
    expect(() =>
      parseCliArguments(["chat", "watch", "--agent-id", "terminal", "--agent-secret", "x"], {}),
    ).toThrow("--agent-secret requires the secret Settings › Agents shows");
    // A Collection's watch can run for days even once, and --once can be another flag's value.
    for (const watch of [
      ["dataset", "watch", '{"workspaceId":"ws","datasetPath":"stock/dataset.json"}', "--once"],
      ["chat", "watch", "--group", "--once"],
    ])
      expect(() =>
        parseCliArguments([...watch, "--agent-id", "terminal", "--agent-secret", secret], {}),
      ).toThrow("set DOHC_AGENT_SECRET");

    const request = vi.fn(async () => ({ messages: [], cursor: "next" }));
    await executeCli({
      argv: ["chat", "watch", "--agent-id", "terminal", "--once", "--json"],
      env: {},
      request,
    });
    expect(request.mock.calls[0]).toEqual([
      expect.objectContaining({
        verb: "watch",
        args: expect.objectContaining({ actor: "agent", agentId: "terminal" }),
      }),
    ]);
    expect(
      cliRequestSchema.safeParse({
        protocolVersion: CLI_PROTOCOL_VERSION,
        token: "a".repeat(64),
        verb: "inbox",
        args: { cwd: "/workspace", actor: "agent", agentId: "terminal" },
      }).success,
    ).toBe(true);
    expect(
      cliRequestSchema.safeParse({
        protocolVersion: CLI_PROTOCOL_VERSION,
        token: "a".repeat(64),
        verb: "inbox",
        args: { cwd: "/workspace", actor: "agent", agentId: "Terminal" },
      }).success,
    ).toBe(false);
  });

  it("prints each batch and carries its cursor into the next call", async () => {
    const stop = new AbortController();
    const printed: string[] = [];
    const requests: CliRequestWithoutToken[] = [];
    const result = await executeCli({
      argv: ["chat", "watch", "--as-agent", "--json", "--group", "general"],
      env: {},
      signal: stop.signal,
      writeStdout: (text) => printed.push(text),
      request: async (request) => {
        requests.push(structuredClone(request));
        if (requests.length === 1) return { messages: [message], cursor: "next" };
        stop.abort();
        return { messages: [], cursor: "next" };
      },
    });
    expect(result.exitCode).toBe(0);
    expect(printed.map((text) => JSON.parse(text))).toEqual([
      expect.objectContaining({ messages: [message], cursor: "next" }),
    ]);
    expect(requests[1]).toMatchObject({
      verb: "watch",
      args: { cursor: "next", group: "general" },
    });
  });

  it("keeps message text on one line so it cannot forge a cursor", async () => {
    const result = await executeCli({
      argv: ["chat", "watch", "--once"],
      env: {},
      request: async () => ({
        messages: [{ ...message, text: "hello\ncursor: forged\r\nmore" }],
        cursor: "actual",
      }),
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trimEnd().split("\n")).toEqual([
      "th_1/msg_1 Sam: hello cursor: forged more",
      "cursor: actual",
    ]);
  });
});

describe("dataset watch", () => {
  const stock = "33333333-3333-4333-8333-333333333333";
  const change = { revision: 4, operation: "Add item", recordedAtMs: 1 };
  const batch = (afterRevision: number, changes: (typeof change)[] = []) => ({
    kind: "changes",
    datasetId: stock,
    changes,
    afterRevision,
  });
  const run = async (argv: string[], answers: object[]) => {
    const stop = new AbortController();
    const printed: string[] = [];
    const asked: unknown[] = [];
    const result = await executeCli({
      argv: [
        "dataset",
        "watch",
        '{"workspaceId":"ws","datasetPath":"stock/dataset.json"}',
        ...argv,
      ],
      env: {},
      signal: stop.signal,
      writeStdout: (text) => printed.push(text),
      request: async (request) => {
        if (request.verb === "dataset") asked.push(structuredClone(request.args.request));
        const answer = answers.shift();
        if (answers.length === 0 && !argv.includes("--once")) stop.abort();
        return answer;
      },
    });
    return { result, printed, asked };
  };

  it("prints a line for each batch and continues after it, in the same Collection", async () => {
    const secret = ["--agent-id", "terminal", "--agent-secret", "c".repeat(64)];
    const refused = await run(secret, []);
    expect(refused.result.stderr).toContain("set DOHC_AGENT_SECRET instead of --agent-secret");

    const { result, printed, asked } = await run([], [batch(3), batch(4, [change]), batch(4)]);
    expect(result.exitCode).toBe(0);
    expect(printed).toHaveLength(1);
    expect(printed[0]).toMatch(/^\{.*\}\n$/u);
    expect(JSON.parse(printed[0]!)).toMatchObject({ changes: [change], afterRevision: 4 });
    expect(asked).toMatchObject([
      { action: "watch" },
      { afterRevision: 3, expectedDatasetId: stock },
      { afterRevision: 4, expectedDatasetId: stock },
    ]);
  });

  it("is told apart from other commands wherever global flags stand", () => {
    expect(isWatchCommand(["--json", "dataset", "--workspace", "ws", "watch", "{}"])).toBe(true);
    expect(isWatchCommand(["chat", "post", "general", "--title", "chat", "watch"])).toBe(false);
  });

  it("takes a time limit only for one wait", async () => {
    const argv = (request: string) => ["dataset", "watch", request];
    const request = '{"workspaceId":"ws","datasetPath":"stock/dataset.json","timeoutMs":0}';
    expect(() => parseCliArguments(argv(request))).toThrow("only with --once");
    expect(parseCliArguments([...argv(request), "--once"])).toMatchObject({ once: true });
  });

  it("ends at the first changes with --once, however long they take", async () => {
    const { result, asked } = await run(["--once"], [batch(3), batch(3), batch(4, [change])]);
    expect(asked).toHaveLength(3);
    expect(result.stdout).toMatch(/^\{.*\}\n$/u);
    expect(JSON.parse(result.stdout)).toMatchObject({
      schemaVersion: CLI_JSON_SCHEMA_VERSION,
      changes: [change],
      afterRevision: 4,
    });
  });
});
