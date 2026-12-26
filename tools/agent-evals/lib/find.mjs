// Finds the listed mistakes in this computer's saved Claude Code sessions. It keeps only where each
// one is (file, call and time), never what was said, so the list can be stored without the sessions.

import { createReadStream, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import { MISTAKES } from "./mistakes.mjs";

export const sessionsRoot = () => join(homedir(), ".claude", "projects");

const resultText = (content) =>
  typeof content === "string" ? content : (content ?? []).map((part) => part.text ?? "").join("\n");

const point = (rule, call, { at, context, background, steps }) => ({
  rule,
  call,
  at,
  context,
  background,
  steps,
});

async function readSession(path, since, model) {
  const calls = new Map();
  const reached = new Set();
  const found = [];
  const session = { started: new Set() };
  let context = 0;
  let isModel = false;
  let ending;
  let steps = 0;
  const background = new Set();
  const lines = createInterface({
    input: createReadStream(path, { highWaterMark: 1 << 20 }),
    crlfDelay: Infinity,
  });
  for await (const text of lines) {
    if (text.includes("<task-id>"))
      for (const [, id] of text.matchAll(/<task-id>(\w+)<\/task-id>/g)) background.delete(id);
    if (!text.includes('"type":"assistant"') && !text.includes('"type":"user"')) continue;
    let line;
    try {
      line = JSON.parse(text);
    } catch {
      continue;
    }
    if (line.isSidechain || (line.type !== "assistant" && line.type !== "user")) continue;
    if (line.type === "assistant") steps += 1;
    if (line.timestamp < since) continue;
    const content = line.message?.content;
    if (line.type === "assistant") {
      if (line.message.model !== "<synthetic>") isModel = line.message.model === model;
      const usage = line.message.usage;
      if (usage)
        context =
          (usage.input_tokens ?? 0) +
          (usage.cache_read_input_tokens ?? 0) +
          (usage.cache_creation_input_tokens ?? 0);
      if (!isModel) continue;
      for (const block of content) {
        if (block.type === "tool_use") {
          calls.set(block.id, {
            id: block.id,
            tool: block.name.replace("mcp__t3-code__", ""),
            input: block.input ?? {},
            at: line.timestamp,
            context,
            background: background.size,
            steps,
          });
          ending = undefined;
        } else if (block.type === "text")
          ending = {
            call: line.uuid,
            text: block.text,
            at: line.timestamp,
            context,
            background: background.size,
            steps,
          };
      }
      continue;
    }
    const results = Array.isArray(content)
      ? content.filter((block) => block.type === "tool_result")
      : [];
    for (const block of results) {
      const call = calls.get(block.tool_use_id);
      if (!call) continue;
      calls.delete(block.tool_use_id);
      call.result = resultText(block.content).slice(0, 4000);
      const started = /background with ID: (\w+)|the background \(ID: (\w+)\)/
        .exec(call.result)
        ?.slice(1)
        .find(Boolean);
      if (started) {
        background.add(started);
        session.started.add(started);
      }
      for (const [id, rule] of Object.entries(MISTAKES)) {
        const happened = rule.happened?.(call, session);
        if (happened || rule.reached?.(call, session)) reached.add(id);
        if (happened) found.push(point(id, call.id, call));
      }
    }
    const typed =
      typeof content === "string"
        ? content
        : (content ?? [])
            .filter((block) => block.type === "text")
            .map((block) => block.text)
            .join("\n");
    // A person's own message is short and starts with words, not a tag T3 Code or Claude Code added.
    if (
      !results.length &&
      !line.isMeta &&
      ending &&
      typed &&
      !/^\s*[<[]|^Update on|^This session is being continued/.test(typed)
    ) {
      reached.add("choice-in-reply");
      if (MISTAKES["choice-in-reply"].ending(ending.text))
        found.push(point("choice-in-reply", ending.call, ending));
      ending = undefined;
    }
  }
  return { reached: [...reached], found };
}

/** Reads every session changed since a date and returns the mistakes with how many sessions could have made them. */
export async function findMistakes({ since, model, match, workers = 8 }) {
  const root = sessionsRoot();
  const files = readdirSync(root)
    .filter((name) => match.test(name))
    .flatMap((name) =>
      readdirSync(join(root, name))
        .filter((file) => file.endsWith(".jsonl"))
        .map((file) => ({ path: join(root, name, file), stat: statSync(join(root, name, file)) })),
    )
    .filter(({ stat }) => stat.mtime.toISOString() >= since)
    .sort((a, b) => b.stat.size - a.stat.size);
  const shares = Array.from({ length: workers }, () => ({ size: 0, paths: [] }));
  for (const { path, stat } of files) {
    const smallest = shares.reduce((least, share) => (share.size < least.size ? share : least));
    smallest.size += stat.size;
    smallest.paths.push(path);
  }
  const parts = await Promise.all(
    shares.map(
      ({ paths }) =>
        new Promise((resolve, reject) => {
          const worker = new Worker(fileURLToPath(import.meta.url), {
            workerData: { paths, since, model },
          });
          worker.once("message", resolve);
          worker.once("error", reject);
        }),
    ),
  );
  return parts.flat();
}

if (!isMainThread && workerData?.paths) {
  const sessions = [];
  for (const path of workerData.paths)
    sessions.push({ path, ...(await readSession(path, workerData.since, workerData.model)) });
  parentPort.postMessage(sessions);
}
