// Run one pair at a time. Validate every case before spending any subscription quota.
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { runCodexSample } from "./codex";
import { pairForCase } from "./folder";
import { grade } from "./grade";

const { values } = parseArgs({
  options: {
    model: { type: "string" },
    case: { type: "string" },
    samples: { type: "string", default: "1" },
    out: { type: "string" },
    "folder-only": { type: "boolean" },
    "dohc-only": { type: "boolean" },
    "dry-run": { type: "boolean" },
  },
});
const { model, out } = values;
const dry = values["dry-run"];
if (values["folder-only"] && values["dohc-only"])
  throw Error("Select one side or omit both flags for pairs.");
if (!model?.trim() || /\bsol\b/i.test(model))
  throw Error("Specify an authorized non-Sol Codex --model");
if (!values.case || (!dry && !out))
  throw Error("Pass --case <ids> and --out <new folder>, or --dry-run with --case");
const samples = Number(values.samples);
if (!/^[1-9]\d*$/.test(values.samples) || !Number.isSafeInteger(samples))
  throw Error("--samples takes a positive whole number");
const ids = values.case.split(",");
if (new Set(ids).size !== ids.length) throw Error("Do not repeat case IDs");
const pairs = await Promise.all(ids.map(pairForCase));
const results = join(out ?? ".", "results.jsonl");
if (!dry) {
  await mkdir(out!, { recursive: true });
  await writeFile(results, "", { flag: "wx" });
}
for (let sample = 1; sample <= samples; sample++) {
  for (const [index, pair] of pairs.entries()) {
    const order: ("folder" | "dohc")[] = values["folder-only"]
      ? ["folder"]
      : values["dohc-only"]
        ? ["dohc"]
        : ["dohc", "folder"];
    if ((sample + index) % 2 === 0) order.reverse();
    for (const setting of order) {
      const evalCase = pair[setting];
      const label = `${evalCase.id} #${sample} ${setting} (${model})`;
      if (dry) {
        console.log(`${label}\n${evalCase.prompt}\n`);
        continue;
      }
      const outcome = await runCodexSample({
        evalCase,
        model,
        paired: setting,
        keepSessionRoute: false,
        timeoutMs: 300_000,
      });
      const { run, usage } = outcome;
      // A blocked shell cannot be scored as a product advantage. Keep the
      // transcript for review, including cases where the agent never tried.
      const unobserved =
        setting === "folder" && run && !run.calls.some((call) => call.tool === "Bash" && call.ok);
      const error = unobserved
        ? "No successful folder command recorded. Check shell availability and the agent response."
        : outcome.error;
      const checks =
        run && !error ? await grade(evalCase.expect, run, evalCase.gradeRun) : undefined;
      const pass = checks?.every((check) => check.pass);
      const row = {
        case: evalCase.id,
        setting,
        sample,
        model,
        usage,
        promptChars: [...evalCase.prompt].length,
        handoffChars: setting === "folder" ? pair.handoffChars : 0,
        pass,
        checks,
        error,
        calls: run?.calls,
        text: run?.text,
      };
      await appendFile(results, JSON.stringify(row) + "\n");
      console.log(`${label} ${error ? "error" : pass ? "pass" : "FAIL"} (${usage.durationMs} ms)`);
      if (error || !run) process.exitCode = 1;
    }
  }
}
