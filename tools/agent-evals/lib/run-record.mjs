// What one sample did, with the questions the cases ask of it.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export class Run {
  calls = [];
  turns = [];
  guarded = [];
  turnsEnded = 0;
  usage = { inputTokens: 0, outputTokens: 0, costUsd: 0, modelTurns: 0, durationMs: 0 };

  constructor(sample) {
    this.sample = sample;
  }
  startTurn(prompt) {
    this.turns.push({ prompt, texts: [] });
  }
  addText(text) {
    if (text.trim()) this.turns.at(-1).texts.push(text);
  }
  addCall(id, tool, input, message) {
    this.calls.push({
      id,
      message,
      tool,
      input,
      turn: this.turns.length - 1,
      result: undefined,
      failed: false,
    });
  }
  addResult(id, text, failed) {
    const call = this.calls.find((item) => item.id === id);
    if (call) Object.assign(call, { result: text, failed });
  }
  addUsage(event) {
    this.turnsEnded += 1;
    const usage = event.usage ?? {};
    this.usage.inputTokens +=
      (usage.input_tokens ?? 0) +
      (usage.cache_creation_input_tokens ?? 0) +
      (usage.cache_read_input_tokens ?? 0);
    this.usage.outputTokens += usage.output_tokens ?? 0;
    this.usage.costUsd = Math.max(this.usage.costUsd, event.total_cost_usd ?? 0);
    this.usage.modelTurns += event.num_turns ?? 0;
    this.usage.durationMs += event.duration_ms ?? 0;
  }

  /** The last thing the agent said to the person, in the last turn or the one asked for. */
  reply(turn = -1) {
    return this.turns.at(turn)?.texts.at(-1) ?? "";
  }
  /** Shell commands, optionally those whose text matches. */
  commands(pattern) {
    return this.calls
      .filter(
        (call) =>
          (call.tool === "Bash" || call.tool === "PowerShell") &&
          (!pattern || pattern.test(call.input.command ?? "")),
      )
      .map((call) => ({ ...call, command: call.input.command ?? "" }));
  }
  uses(tool) {
    return this.calls.filter((call) => call.tool === tool);
  }
  /** The first call whose result matches: how a case spots the error agents hit in real work. */
  resultLike(pattern) {
    return this.calls.find((call) => pattern.test(call.result ?? ""));
  }
  get questions() {
    return this.uses("AskUserQuestion").flatMap((call) => call.input.questions ?? []);
  }
  get state() {
    return JSON.parse(readFileSync(join(this.sample.sampleDir, "state.json"), "utf8"));
  }
  /** Changes the made-up state between turns, such as a pull request's checks passing. */
  change(edit) {
    const state = this.state;
    edit(state);
    writeFileSync(join(this.sample.sampleDir, "state.json"), JSON.stringify(state));
  }
  /** Calls the stand-in commands received, so `pnpm` run inside a script still counts. */
  get standIns() {
    const path = join(this.sample.sampleDir, "stand-in.jsonl");
    return existsSync(path)
      ? readFileSync(path, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
      : [];
  }
  read(path) {
    const full = join(this.sample.project, path);
    return existsSync(full) ? readFileSync(full, "utf8") : "";
  }
  git(...args) {
    return execFileSync("git", args, {
      cwd: this.sample.project,
      env: this.sample.env,
      encoding: "utf8",
    }).trim();
  }
}

export const brief = (text, length = 220) => {
  const line = String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return line.length > length ? `${line.slice(0, length)}…` : line;
};
