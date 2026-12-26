// Replays: take a real saved session, stop just before the agent made a mistake, and ask Claude Code
// for its next step again. Nothing in the step runs: every tool call is refused, and the sample ends
// as soon as the step is complete. The saved session is read, never changed or copied out.

import { existsSync } from "node:fs";
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import { answerKey } from "./replay-gate.mjs";

const KEPT = new Set(["user", "assistant", "attachment", "system"]);
const T3 = "mcp__t3-code__";

/** Changes every string in a saved line, except the model's own thinking, which is signed. */
function mapStrings(value, change) {
  if (typeof value === "string") return change(value);
  if (Array.isArray(value)) return value.map((item) => mapStrings(item, change));
  if (!value || typeof value !== "object") return value;
  if (value.type === "thinking" || value.type === "redacted_thinking") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      /^(uuid|parentUuid|id|signature|tool_use_id)$/.test(key) ? item : mapStrings(item, change),
    ]),
  );
}

const pathForms = (path) => {
  const forward = path.split("\\").join("/");
  const drive = /^([a-z]):(.*)$/i.exec(forward);
  return [
    path,
    path.split("\\").join("\\\\"),
    forward,
    ...(drive ? [`/${drive[1].toLowerCase()}${drive[2]}`] : []),
  ];
};

/**
 * On resume, Claude Code tells the model that work it had in the background was stopped, which the real
 * session never heard. It finds that work by these fields, which the model does not see.
 */
export function keepWorkRunning(line) {
  if (line.attachment?.type === "task_status")
    return { ...line, attachment: { ...line.attachment, taskType: "replayed" } };
  const result = line.toolUseResult;
  if (!result || typeof result !== "object" || Array.isArray(result)) return line;
  return {
    ...line,
    toolUseResult: Object.fromEntries(
      Object.entries(result).filter(([key]) => !key.startsWith("background")),
    ),
  };
}

/** The lines before the step that made the mistake, and the prompt that led to it. */
function stepIndex(lines, call) {
  const holds = (line) =>
    line.type === "assistant" && line.message.content.some((block) => block.id === call);
  const found = lines.find(holds) ?? lines.find((line) => line.uuid === call);
  if (!found) throw new Error(`the saved session has no call ${call}`);
  const step = found.message.id;
  return lines.findIndex((line) => line.type === "assistant" && line.message.id === step);
}

export function cutBefore(lines, call) {
  const at = stepIndex(lines, call);
  const before = lines.slice(0, at).filter((line) => KEPT.has(line.type) && !line.isSidechain);
  let last = before.length - 1;
  while (last >= 0 && before[last].type !== "user" && before[last].type !== "assistant") last -= 1;
  const content = before[last]?.message.content;
  const answered = Array.isArray(content) && content.some((block) => block.type === "tool_result");
  if (before[last]?.type === "user" && !answered)
    return { before: before.slice(0, last), prompt: content };
  return { before, prompt: undefined };
}

/** Whether a saved session has anything before the mistake to start from. */
export async function canReplay(source, call) {
  const lines = (await readFile(source, "utf8"))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  try {
    return cutBefore(lines, call).before.some((line) => line.type === "assistant");
  } catch {
    return false;
  }
}

const today = () => new Date().toLocaleDateString("en-CA");

const skillText = (text) =>
  /^Base directory for this skill: \S*?[\\/]([\w-]+)\s*\n/.exec(text)?.[1];

/** Puts this environment's instructions, system prompt and skills where the saved session had its own. */
export async function useEnvironment(lines, environment, edits, project) {
  const read = async (path) =>
    existsSync(join(environment.root, path))
      ? readFile(join(environment.root, path), "utf8")
      : undefined;
  const applied = new Set();
  const own = async (file) => {
    if (file.type === "User") return read("home/.claude/CLAUDE.md");
    if (!file.path || !insideFolder(project, file.path)) return undefined;
    const path = relative(project, file.path);
    if (!/(?:^|[\\/])(?:AGENTS|CLAUDE)\.md$/.test(path)) return undefined;
    return read(join("project", path));
  };
  const next = [];
  for (const line of lines) {
    const attachment = line.attachment;
    if (attachment?.type === "date") {
      // Claude Code announces a new day, and an agent that hears days have passed checks everything again.
      next.push(
        mapStrings(line, (text) =>
          text === line.timestamp ? text : text.split(attachment.date).join(today()),
        ),
      );
      continue;
    }
    if (attachment?.type === "instructions") {
      const files = await Promise.all(
        attachment.files.map(async (file) => {
          const replacement = await own(file);
          return replacement === undefined ? file : { ...file, content: replacement.trim() };
        }),
      );
      const swaps = attachment.files.flatMap((file, i) =>
        file !== files[i] && file.content ? [[file.content, files[i].content]] : [],
      );
      const swap = (text) => {
        let start = 0;
        let result = "";
        for (const [from, to] of swaps) {
          const at = text.indexOf(from, start);
          if (at === -1) continue;
          result += text.slice(start, at) + to;
          start = at + from.length;
        }
        return result + text.slice(start);
      };
      if (swaps.length) applied.add("instructions");
      next.push({
        ...line,
        attachment: {
          ...attachment,
          files,
        },
        rendered: mapStrings(line.rendered, swap),
      });
      continue;
    }
    if (attachment?.type === "prompt_snapshot" && environment.systemPrompt) {
      // T3 Code's own text is the last part, after Claude Code's.
      const parts = attachment.systemPrompt;
      const at = parts.findIndex((part) => part.includes("## T3 Code orchestration"));
      if (at >= 0) applied.add("system prompt");
      next.push({
        ...line,
        attachment: {
          ...attachment,
          systemPrompt: parts.map((part, index) =>
            index === at ? environment.systemPrompt.trim() : part,
          ),
        },
      });
      continue;
    }
    if (line.type === "assistant") {
      next.push(line);
      continue;
    }
    const texts = [];
    const changed = mapStrings(line, (text) => {
      let result = text;
      for (const { from, to } of edits) {
        if (!result.includes(from)) continue;
        result = result.split(from).join(to);
        applied.add("text it had read");
      }
      if (result.length > 80) texts.push(skillText(result));
      return result;
    });
    const skill = texts.find(Boolean);
    const body =
      skill &&
      ((await read(`home/.claude/skills/${skill}/SKILL.md`)) ??
        (await read(`project/.agents/skills/${skill}/SKILL.md`)));
    if (body) applied.add(`skill ${skill}`);
    const fresh = body?.replace(/^---\n[\s\S]*?\n---\n/, "").trim();
    next.push(
      fresh
        ? mapStrings(changed, (text) =>
            skillText(text) === skill ? `${text.split("\n")[0]}\n\n${fresh}` : text,
          )
        : changed,
    );
  }
  return { lines: next, applied: [...applied] };
}

/** Every deferred tool the saved session could still load, by server. */
function toolServers(lines, environment) {
  const names = new Set();
  const instructions = {};
  for (const { attachment } of lines) {
    if (attachment?.type === "deferred_tools_delta") {
      for (const name of attachment.addedNames ?? []) names.add(name);
      for (const name of attachment.removedNames ?? []) names.delete(name);
    }
    if (attachment?.type === "mcp_instructions_delta")
      (attachment.addedNames ?? []).forEach(
        (name, index) =>
          (instructions[name.replace(/[^\w-]/g, "_")] = {
            name,
            text: attachment.addedBlocks[index].replace(/^## [^\n]*\n/, ""),
          }),
      );
  }
  const servers = {};
  for (const name of names) {
    const [, server, tool] = /^mcp__(.+?)__(.+)$/.exec(name) ?? [];
    // A plugin's server is named `plugin:figma:figma`, which its tools' names spell with underscores.
    if (server)
      (servers[instructions[server]?.name ?? server] ??= {
        instructions: instructions[server]?.text,
        tools: [],
      }).tools.push({
        name: tool,
        description: tool.replaceAll("_", " "),
        inputSchema: { type: "object" },
      });
  }
  const known = new Map(environment.tools.map((tool) => [tool.name, tool]));
  const t3 = servers["t3-code"]?.tools ?? [];
  const always = environment.tools.filter(
    (tool) => tool.alwaysLoad && !t3.some(({ name }) => name === tool.name),
  );
  servers["t3-code"] = { tools: [...t3.map((tool) => known.get(tool.name) ?? tool), ...always] };
  return servers;
}

const LOOKS =
  /^(?:pull_request_read|list_thread_pull_requests|t3_thread_read|t3_thread_list|t3_pending_request|orchestrator_capabilities)$/;

/** What T3 Code's read-only tools last answered, by tool and the pull request or thread asked about. */
function recordedAnswers(lines) {
  const asked = new Map();
  const answers = {};
  for (const line of lines)
    for (const block of Array.isArray(line.message?.content) ? line.message.content : []) {
      if (
        block.type === "tool_use" &&
        block.name.startsWith(T3) &&
        LOOKS.test(block.name.slice(T3.length))
      )
        asked.set(block.id, answerKey(block.name, block.input));
      else if (block.type === "tool_result" && !block.is_error && asked.has(block.tool_use_id))
        answers[asked.get(block.tool_use_id)] =
          typeof block.content === "string"
            ? block.content
            : (block.content ?? []).map((part) => part.text ?? "").join("\n");
    }
  return answers;
}

/** Writes the cut session into the sample's own Claude Code folder and returns how to resume it. */
export async function prepareReplay({ replay, source, environment, edits, sampleDir, home }) {
  const lines = (await readFile(source, "utf8"))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const folder = lines.find((line) => line.cwd)?.cwd;
  // The person's home and the session's folder move into the sample, so Claude Code finds the same paths there.
  const person = /^(?:[A-Z]:\\Users\\[^\\]+|\/Users\/[^/]+|\/home\/[^/]+)/.exec(folder)?.[0];
  const project = person ? join(home, folder.slice(person.length)) : join(sampleDir, "project");
  if (!insideFolder(home, project) && project !== join(sampleDir, "project"))
    throw new Error("Saved project path is outside the sample");
  const { before, prompt } = cutBefore(lines, replay.call);
  if (!before.length) throw new Error("the mistake was in the first step; write it as a case");
  const moves = [
    [folder, project],
    [replay.home ?? homedir(), home],
  ].flatMap(([from, to]) => pathForms(from).map((form, index) => [form, pathForms(to)[index]]));
  // The new paths hold the old home's name nowhere, so one pass over the text cannot move a path twice.
  const pattern = new RegExp(
    moves.map(([from]) => from.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")).join("|"),
    "g",
  );
  const target = new Map(moves);
  const move = (text) => text.replace(pattern, (from) => target.get(from));
  const { lines: ready, applied } = await useEnvironment(
    before.map((line) => keepWorkRunning(mapStrings(line, move))),
    environment,
    edits,
    project,
  );
  const session = lines.find((line) => line.sessionId).sessionId;
  if (!/^[\w-]+$/.test(session)) throw new Error("Invalid saved session ID");
  const saved = join(
    home,
    ".claude",
    "projects",
    project.replace(/[^a-zA-Z0-9]/g, "-"),
    `${session}.jsonl`,
  );
  await mkdir(dirname(saved), { recursive: true });
  await mkdir(project, { recursive: true });
  await writeFile(saved, `${ready.map((line) => JSON.stringify(line)).join("\n")}\n`);
  for (const [from, to] of [
    ["home/.claude/skills", join(home, ".claude", "skills")],
    ["home/.claude/CLAUDE.md", join(home, ".claude", "CLAUDE.md")],
    ["project/.claude/skills", join(project, ".claude", "skills")],
    ["project/AGENTS.md", join(project, "AGENTS.md")],
    ["project/CLAUDE.md", join(project, "CLAUDE.md")],
  ])
    if (existsSync(join(environment.root, from)))
      await cp(join(environment.root, from), to, { recursive: true });
  const effort = lines
    .slice(0, stepIndex(lines, replay.call))
    .findLast((line) => line.type === "api-request")?.params?.output_config?.effort;
  const original =
    ready.findLast((line) => line.attachment?.type === "environment")?.attachment.snapshot ?? {};
  // A recorded --add-dir can name another checkout on the real host. Never create or grant it.
  const place = {
    ...original,
    additionalWorkingDirectories: (original.additionalWorkingDirectories ?? []).filter(
      (dir) => isAbsolute(dir) && insideFolder(sampleDir, dir),
    ),
  };
  return {
    project,
    place,
    session,
    saved,
    prompt: prompt && mapStrings(prompt, move),
    servers: toolServers(before, environment),
    answers: recordedAnswers(ready),
    applied,
    effort,
    seen: ready,
  };
}

/** The changed passages between two environments, so text a session had already read can change too. */
export function textEdits(before, after) {
  const [a, b] = [before.split("\n"), after.split("\n")];
  const table = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i -= 1)
    for (let j = b.length - 1; j >= 0; j -= 1)
      table[i][j] =
        a[i] === b[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
  const edits = [];
  let [i, j] = [0, 0];
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      i += 1;
      j += 1;
    } else {
      const from = [];
      const to = [];
      const anchor = i ? a[i - 1] : undefined;
      while ((i < a.length || j < b.length) && !(i < a.length && j < b.length && a[i] === b[j])) {
        if (j >= b.length || (i < a.length && table[i + 1][j] >= table[i][j + 1]))
          from.push(a[i++]);
        else to.push(b[j++]);
      }
      const whole = from.join("\n").trim().length > 20;
      if (whole) edits.push({ from: from.join("\n"), to: to.join("\n") });
      else if (anchor?.trim().length > 20)
        edits.push({ from: [anchor, ...from].join("\n"), to: [anchor, ...to].join("\n") });
    }
  }
  return edits;
}

export const insideFolder = (root, path) =>
  !isAbsolute(relative(root, path)) && !relative(root, path).startsWith("..");
