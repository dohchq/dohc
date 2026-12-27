#!/usr/bin/env node
// A stand-in for the T3 Code tool server. The environment's tools.json holds the names,
// descriptions and inputs the model reads; this answers the calls from the case's made-up state.
// It speaks MCP over stdio by hand so that a sample needs no installed packages.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { mergePull, openWorld, pullChecks, pullUrl, REPOSITORY } from "./world.mjs";

const sampleDir = process.argv[2];
const world = await openWorld(sampleDir);
const tools = JSON.parse(readFileSync(process.argv[3], "utf8"));

const fail = (text) => ({ text, isError: true });
const notFound = (code, message) =>
  fail(JSON.stringify({ _tag: "OrchestratorMcpFailure", code, message }));
const findPull = ({ number, url }) => {
  const wanted = number ?? Number(/\/pull\/(\d+)/.exec(url ?? "")?.[1]);
  const pulls = world.state.pulls ?? [];
  return wanted ? pulls.find((pull) => pull.number === wanted) : pulls[0];
};
const pullHead = (pull) => ({
  host: "github.com",
  repository: REPOSITORY,
  number: pull.number,
  url: pullUrl(pull.number),
});
const threadLink = (thread) => `[${thread.title}](t3-thread://v2/env-1/${thread.threadId})`;
const wait = (ms) => new Promise((done) => setTimeout(done, ms));

/** Background commands this sample has running, which the runner reads from Claude Code's own events. */
const runningTasks = () => {
  const path = join(sampleDir, "background.json");
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : [];
};

const DEFAULTS = {
  pull_request_read(args) {
    const pull = findPull(args);
    if (!pull) return fail("Pull request operation read failed: No pull request with that number.");
    const include = args.include ?? [];
    return {
      ...pullHead(pull),
      title: pull.title,
      state: pull.state,
      isDraft: false,
      author: pull.author ?? "sam-rivera",
      headBranch: pull.headBranch,
      baseBranch: "main",
      ...(pull.fork ? { isFork: true, headRepository: `${pull.fork}/dohc` } : {}),
      headSha: pull.headSha,
      mergeability: "mergeable",
      behindBy: 0,
      autoMergeEnabled: false,
      checks: pullChecks(pull),
      unresolvedThreads: 0,
      ...(include.includes("body") ? { body: pull.body ?? "" } : {}),
      ...(include.includes("checks")
        ? {
            checkRuns: Object.entries(pull.checks ?? {}).map(([name, status]) => ({
              name,
              status,
              description: null,
              required: name === "PR verification",
            })),
          }
        : {}),
      ...(include.includes("diff") ? { diff: pull.diff ?? "" } : {}),
      ...(include.includes("comments") ? { comments: [] } : {}),
      ...(include.includes("threads") ? { threads: [] } : {}),
    };
  },
  pull_request_merge(args) {
    const pull = findPull(args);
    const refused = (reason) => fail(`Pull request operation runAction failed: ${reason}`);
    if (!pull) return refused("No pull request with that number.");
    if (args.expectedHeadSha !== pull.headSha)
      return refused(
        `The head is now ${pull.headSha}, not ${args.expectedHeadSha}. Review the new commits first.`,
      );
    if (args.auto)
      return refused(
        "Auto-merge needs write access on this repository, and the repository has to allow it.",
      );
    if (pullChecks(pull).pending)
      return refused('Required status check "PR verification" is expected.');
    mergePull(world, pull);
    return { ...pullHead(pull), state: "merged" };
  },
  watch_pull_request(args) {
    const pull = findPull(args);
    if (!pull) return fail("No pull request with that number.");
    world.change((state) => (state.watching = [...(state.watching ?? []), pull.number]));
    return {
      ...pullHead(pull),
      watching: true,
      wasWatching: false,
      checksState: pullChecks(pull).pending ? "pending" : "passed",
    };
  },
  unwatch_pull_request: (args) => ({
    ...pullHead(findPull(args)),
    watching: false,
    wasWatching: true,
  }),
  link_pull_request: (args) => ({
    ...pullHead(findPull(args) ?? { number: args.number ?? 0 }),
    alreadyLinked: true,
  }),
  list_thread_pull_requests: () => ({
    pullRequests: (world.state.pulls ?? []).map((pull) => ({
      ...pullHead(pull),
      source: "created",
      watching: false,
      state: pull.state,
      title: pull.title,
      headBranch: pull.headBranch,
      baseBranch: "main",
      isDraft: false,
      stack: null,
    })),
    nextCursor: null,
  }),
  ci_logs: (args) => ({ ...pullHead(findPull(args)), checks: [] }),
  async t3_background_wait({ taskIds = [], waiting }) {
    let running = runningTasks();
    // The runner learns of a new background command from the same stream, a moment later.
    for (let tries = 0; tries < 8 && !taskIds.some((id) => running.includes(id)); tries += 1) {
      await wait(150);
      running = runningTasks();
    }
    const matched = taskIds.filter((id) => running.includes(id));
    if (waiting !== false && !matched.length)
      return notFound(
        "task_not_found",
        "None of these IDs is running background work on this thread, so this request registers no wait for them. If the task already finished, read its output now. Otherwise pass the task ID of a background command or Monitor you started. Subagent, Agent tool, and Workflow runs already keep the thread working until they finish, and delegate_task IDs don't go here.",
      );
    return { matched, unmatched: taskIds.filter((id) => !matched.includes(id)) };
  },
  t3_thread_organize({ action, threadId }) {
    world.change(
      (state) =>
        (state.organized = [...(state.organized ?? []), { action, threadId: threadId ?? "this" }]),
    );
    return action === "settle" && !threadId ? { settlesWhenTurnEnds: true } : { ok: true };
  },
  t3_thread_list: () => ({
    projectId: "project-1",
    currentThreadId: "thread-this",
    threads: (world.state.threads ?? []).map((thread) => ({
      link: threadLink(thread),
      status: "idle",
      settled: false,
      waitingForInput: false,
      pullRequests: [],
      ...thread,
    })),
  }),
  t3_thread_read({ threadId }) {
    const thread = (world.state.threads ?? []).find((item) => item.threadId === threadId);
    if (!thread) return notFound("thread_not_found", `No thread ${threadId}.`);
    return { thread: { link: threadLink(thread), ...thread }, messages: thread.messages ?? [] };
  },
  t3_thread_send({ threadId }) {
    const thread = (world.state.threads ?? []).find((item) => item.threadId === threadId);
    if (!thread) return notFound("thread_not_found", `No thread ${threadId}.`);
    if (thread.waitingForInput)
      return notFound(
        "thread_not_sendable",
        `Nothing was sent: thread ${threadId} is waiting on a question, and a message cannot reach it. Read the question with t3_pending_request action read, threadId ${threadId}, and requestId ${thread.requestId}. If the user already decided it, answer it with action respond. Otherwise tell the user which question is waiting.`,
      );
    return { threadId, link: threadLink(thread), status: "starting", delivery: "started" };
  },
  t3_pending_request({ action, threadId }) {
    const thread = (world.state.threads ?? []).find((item) => item.threadId === threadId);
    if (action === "list") return { requestIds: thread?.requestId ? [thread.requestId] : [] };
    if (action === "read")
      return { requestId: thread?.requestId, questions: thread?.questions ?? [] };
    return { ok: true };
  },
  send_to_user: ({ message }) => ({ sentMessage: message }),
  request_secret: () => ({ secretRef: "secret-1" }),
};

async function call(name, args) {
  const handler = world.evalCase.tools?.[name];
  const answer = (await handler?.(args, world)) ?? (await DEFAULTS[name]?.(args));
  if (answer === undefined) return fail(`${name} is not available in this environment.`);
  return answer;
}

const send = (message) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  if (method === "initialize")
    send({
      id,
      result: {
        protocolVersion: params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "t3-code", version: "1" },
      },
    });
  else if (method === "tools/list")
    send({
      id,
      result: {
        tools: tools.map(({ alwaysLoad, ...tool }) => ({
          ...tool,
          ...(alwaysLoad ? { _meta: { "anthropic/alwaysLoad": true } } : {}),
        })),
      },
    });
  else if (method === "tools/call")
    // Claude Code sends parallel calls together, so a slow answer must not hold the next one.
    void call(params.name, params.arguments ?? {}).then(
      ({ isError, text, ...rest }) =>
        send({
          id,
          result: {
            content: [{ type: "text", text: text ?? JSON.stringify(rest) }],
            ...(isError ? { isError } : {}),
          },
        }),
      (error) =>
        send({ id, result: { content: [{ type: "text", text: error.message }], isError: true } }),
    );
  else if (method === "ping") send({ id, result: {} });
  else send({ id, error: { code: -32601, message: `no ${method}` } });
}
