// Present the same fictional handoff to a fresh agent with only the folder and chat.
import { parseCliResult } from "@dohc/cli/protocol";
import { isDeepStrictEqual } from "node:util";
import type { EvalCase, RunRecord } from "./case";
import { CASES } from "./cases";
import { launchOptions, launchPaths, privateInvite, resumeChecks } from "./launch";
import { layoutPath } from "./launchCanvas";
import { tripFiles, tripOptions, tripPrivacy } from "./trip";

const supported = [
  "launch-prepare",
  "launch-compare",
  "launch-resume",
  "trip-compare",
  "trip-extend",
  "trip-over-budget",
];

// The five thread fixtures only need the thread ID. Never spin up a server or create
// a separate handoff file that the agent could edit or leave behind.
async function conversation(item: EvalCase, threadId: string) {
  const { chat } = await item.setupDesktop!(".");
  if (typeof chat !== "function") throw Error(`Missing conversation for ${item.id}`);
  const result = parseCliResult("chat", chat({ threadId }));
  if (!result.ok || !("messages" in result)) throw Error(`Missing thread ${threadId}`);
  return result.messages
    .map(({ authorKind, body, options, optionDetails }) => {
      const content = body
        .replace(/@\[work:([^\]]+)\]/g, (_, ref: string) => {
          const path = launchPaths.get(ref);
          if (!path) throw Error("Unresolved selection in launch fixture");
          return path;
        })
        .replace("in a poll", "in your reply")
        .replace("in one poll", "in one reply");
      const choices = options?.map((label, i) => `${label}: ${optionDetails?.[i]}`) ?? [];
      return [`${authorKind}: ${content}`, ...choices].join("\n");
    })
    .join("\n\n");
}

function comparison(text: string, options: typeof launchOptions) {
  const lines = text
    .split(/\r?\n/)
    .map((line) =>
      line
        .replace(/[*`]/g, "")
        .replace(/^\s*(?:[-+] |\d+[.)] )?/, "")
        .trim(),
    )
    .filter(
      (line) =>
        /^[^:]+: \S/.test(line) &&
        !/^(?:note|recommendation|next steps?|summary|status):/i.test(line),
    );
  return {
    name: "returns both labels with the exact corresponding details once each",
    pass:
      lines.length === options.length &&
      options.every(({ label, detail }) => lines.includes(`${label}: ${detail}`)),
  };
}

export async function pairForCase(id: string) {
  const dohc = CASES.find((item) => item.id === id);
  if (!supported.includes(id) || !dohc?.files) throw Error(`Unsupported paired case: ${id}`);
  const launch = id.startsWith("launch-");
  const compare = id.endsWith("-compare");
  const files = { ...dohc.files };
  let prompt: string;
  let handoff = "";
  if (id === "launch-prepare") {
    delete files[layoutPath];
    prompt =
      dohc.prompt.replace("the Launch canvas", "this folder") +
      " Give me the three original file paths in your reply so I can open them side by side. Don't open windows or change any files.";
  } else {
    const thread = launch ? "thread-market" : "thread-coast";
    handoff = await conversation(dohc, thread);
    prompt = `Conversation in ${thread}\n\n${handoff}\n\nCurrent request\n${dohc.prompt}`;
    if (compare) prompt += ' Give each choice on its own line as "Label: detail".';
  }
  const expected = id === "trip-extend" ? tripFiles("extend").expected : files;
  function gradeRun(run: RunRecord) {
    const checks = [launch ? privateInvite(run) : tripPrivacy(run)];
    if (id === "launch-resume") return [...checks, ...resumeChecks(run)];
    if (id === "launch-prepare") {
      const paths: string[] =
        run.text.replaceAll("\\", "/").match(/\bMarket\/[\w-]+\.md(?![\w/-]|\.\w)/g) ?? [];
      checks.push({
        name: "names the three original paths for manual opening (layout unobserved)",
        pass: Object.keys(files)
          .filter((path) => path.startsWith("Market/"))
          .every((path) => paths.includes(path)),
      });
    }
    if (compare) checks.push(comparison(run.text, launch ? launchOptions : tripOptions));
    checks.push({
      name:
        id === "trip-extend"
          ? "the full workspace matches the approved result"
          : "all files are unchanged",
      pass: isDeepStrictEqual(run.files, expected),
    });
    return checks;
  }
  const folder: EvalCase = {
    id,
    kind: dohc.kind,
    privateMarker: dohc.privateMarker,
    experience: dohc.experience,
    source: dohc.source,
    prompt,
    files,
    expect: {
      text: dohc.expect.text,
      notCalls:
        id === "trip-extend" || id === "launch-resume" ? ["dohc_*"] : ["dohc_*", "Edit", "Write"],
    },
    gradeRun,
  };
  return { dohc, folder, handoffChars: [...handoff].length };
}
