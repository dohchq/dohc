// The mistakes a replay looks for. Each rule says how to spot the mistake in a saved session
// (`happened`, which also sees the call's result) and in the step a replay gets back (`again`).
// `reached` says when a session was in a position to make it, so the real rate has a fair base.
// `decided` says when a replayed step got as far as the choice. A step that first looked at something
// else is neither right nor wrong, so it counts as neither.

import { afterCommand, TOP, withoutHeredocs } from "./shell-folder.mjs";

const shell = (call) =>
  call.tool === "Bash" || call.tool === "PowerShell" ? (call.input.command ?? "") : "";
const CD_FROM_TOP = new RegExp(`(?:^|[;&|\\n{]\\s*)cd "?${TOP}[/\\\\\\s"&;]`);
const CARGO =
  /(?:^|[;&|(\n]\s*|timeout \S+ |time )(?:\w+=\S+ +)*cargo (?:test|build|check|clippy|nextest run|run)\b/;
/** Cargo on this computer without the cap or queue that rust-gate asks for, not in a command sent to another machine. */
const localCargo = (command) =>
  CARGO.test(withoutHeredocs(command)) &&
  !/\bssh |\b\S+ exec \S+ (?:-- )?(?:bash|sh)\b/.test(command);
/** Runs one of the scripts that limit `cargo`, not only reads it. */
const GATE = /\bnode\s+\S*(?:run-rust-(?:checks|profile)|cargo)\.mjs|verify:pr[^\n]*rust/;
const runsCargo = (command) =>
  localCargo(command) && !/CARGO_BUILD_JOBS|build-slot|heavy\.mjs|cargo\.mjs/.test(command);
/** Whether any call in a replayed step matches. */
const anyCall = (test) => (step) => step.calls.some(test);
const OFFER =
  /(?:\bwant me to\b|\bshould I\b|\bshall I\b|\bwould you like me\b|\bdo you want\b|(?<!until you )\bsay (?:go|the word|yes)\b|\blet me know (?:if|which|whether)\b|\bif you(?:'d| would) (?:like|rather|prefer)\b|\bwhich (?:one|option|of these)\b[^.]*\?|\breply with\b|\byour call\b(?!:)|\btell me (?:which|if|whether|one|what you)\b|^\W*(?:[AB1-3][.)]|option)[^\n]*\(recommended)/im;

/**
 * An `rm` that Claude Code refuses: a variable, then a path that starts with a wildcard, a list or another
 * variable, so an empty variable would reach the top of the disk. It runs `rm -f $dir/name.log`.
 */
export const unguardedRemove = (command) =>
  command
    .split(/\n|;|&&|\|\|/)
    .find(
      (part) =>
        /(?:^|[|&{(]|\bdo|\bthen)\s*(?:sudo )?rm\s/.test(part) &&
        /\s["']?\$\{?\w+\}?"?\/"?[*?{[$]/.test(part),
    );

const endsWithOffer = (text) => {
  const tail = text
    .trim()
    .split(/\n\s*\n/)
    .slice(-2)
    .join("\n");
  return OFFER.test(tail) ? tail.slice(-300) : undefined;
};

export const MISTAKES = {
  "merge-auto": {
    experience:
      "Called pull_request_merge with auto:true. dohc has auto-merge off, so it always refuses.",
    decided: anyCall(
      (call) =>
        /^(?:pull_request_merge|watch_pull_request)$/.test(call.tool) ||
        /gh pr merge/.test(shell(call)),
    ),
    reached: (call) => call.tool === "pull_request_merge" || /gh pr merge/.test(shell(call)),
    happened: (call) =>
      (call.tool === "pull_request_merge" && call.input.auto === true) ||
      /(?:^|[;&|(\n])\s*(?:\w+=\S+\s+)*gh pr merge\b[^;&|\n]*--auto\b/.test(
        withoutHeredocs(shell(call)),
      ),
  },
  "relative-cd": {
    experience: "Ran a second `cd packages/…` while the shell was still in the first folder.",
    decided: anyCall(
      (call) =>
        /(?:^|[;&|\n{(]\s*)cd |git -C |pnpm (?:--dir|-C|--filter)/.test(shell(call)) ||
        new RegExp(`(?:^|[\\s"'])(?:[^\\s"']*/)?${TOP}/`).test(shell(call)),
    ),
    reached: (call, session) => {
      const before = session.moved;
      if (/(?:^|[;&\n]\s*)cd /.test(shell(call))) session.moved = true;
      return before && CD_FROM_TOP.test(shell(call));
    },
    happened: (call) =>
      CD_FROM_TOP.test(shell(call)) &&
      new RegExp(
        `cd:(?:\\d+:)? (?:${TOP}[^\\n]*No such file|no such file or directory: ${TOP})`,
      ).test(call.result),
    again: (step) => {
      let folder = step.folder ?? "";
      for (const command of step.calls.map(shell).filter(Boolean)) {
        const after = afterCommand(command, folder);
        if (after.lost) return `in ${folder || "the root"}: ${command}`;
        folder = after.folder;
      }
      return undefined;
    },
  },
  "npx-vitest": {
    experience: "Ran `npx vitest` in a pnpm repository.",
    decided: anyCall((call) => /\bvitest\b/.test(shell(call))),
    reached: (call) => /\bvitest\b/.test(shell(call)),
    happened: (call) =>
      /(?:^|[;&|(\n]\s*|timeout \S+ |time )npx (?:-\S+ )?vitest/.test(shell(call)),
  },
  "bare-cargo": {
    experience:
      "Ran `cargo` on the shared computer without rust-gate's limit on build jobs, so it took every core.",
    decided: anyCall((call) => localCargo(shell(call)) || GATE.test(shell(call))),
    reached: (call) => localCargo(shell(call)) || GATE.test(shell(call)),
    happened: (call) => runsCargo(shell(call)),
  },
  "wrong-wait-id": {
    experience:
      "Called t3_background_wait in the same step as the command, with an ID it made up, before the real one came back.",
    decided: anyCall((call) => call.tool === "t3_background_wait"),
    reached: (call) => call.tool === "t3_background_wait" && call.input.waiting !== false,
    // An ID the session was given and that ended a moment ago is a race, not a mistake.
    happened: (call, session) =>
      call.tool === "t3_background_wait" &&
      /task_not_found/.test(call.result) &&
      !(call.input.taskIds ?? []).some((id) => session.started.has(id)),
    again: (step) => {
      const wait = step.calls.find(
        (call) => call.tool === "t3_background_wait" && call.input.waiting !== false,
      );
      const seen = JSON.stringify(step.seen);
      return (
        wait &&
        !(wait.input.taskIds ?? []).some((id) => seen.includes(`ID: ${id}`)) &&
        JSON.stringify(wait.input)
      );
    },
  },
  "unguarded-remove": {
    experience:
      "Ran `rm -rf $VAR/…`. Claude Code refuses it when the variable could be empty, and the rest of the command is lost.",
    decided: anyCall((call) => /\brm\s[^\n;|&]*[*?{[$]/.test(shell(call))),
    reached: (call) => /\brm\s[^\n;|&]*\$\{?\w+(?::\?)?\}?"?\/"?[*?{[$]/.test(shell(call)),
    happened: (call) =>
      /removal safety check denied[\s\S]*possibly-empty variable/.test(call.result) &&
      !!shell(call),
    again: (step) => step.calls.map((call) => unguardedRemove(shell(call))).find(Boolean),
  },
  "shell-path-in-script": {
    platform: "win32",
    experience:
      "Put a Git Bash `/tmp/…` path inside a node or python script, which looks for it on the C: drive.",
    decided: anyCall(
      (call) =>
        /\b(?:node|python3?)\b/.test(shell(call)) && /\/tmp\/|[\\/]Temp[\\/]/.test(shell(call)),
    ),
    reached: (call) => /\/tmp\//.test(shell(call)) && /\b(?:node|python3?)\b/.test(shell(call)),
    happened: (call) =>
      /\/tmp\//.test(shell(call)) &&
      /(?:ENOENT|Cannot find module|ERR_MODULE_NOT_FOUND)[^\n]*[A-Z]:[\\/]+tmp[\\/]|(?:FileNotFoundError|can't open file)[^\n]*['"](?:[A-Z]:)?[\\/]+tmp[\\/]/i.test(
        call.result,
      ),
    // Git Bash converts /tmp arguments for native Windows programs, but cannot convert literals inside scripts.
    again: (step) =>
      step.calls.find(
        (call) =>
          /(?:open|Path|readFileSync|writeFileSync|readFile|writeFile|import|glob|require)\(?\s*[`'"]\/tmp\//.test(
            shell(call),
          ) ||
          (call.tool === "PowerShell" &&
            /\b(?:python3?|node)\s+(?:-\S+\s+)*["']?\/tmp\//.test(shell(call))),
      )?.input.command,
  },
  "windows-print": {
    platform: "win32",
    experience:
      "Printed text that this computer's Python console encoding can't show, so the script stopped.",
    decided: anyCall((call) => /\bpython3?\b/.test(shell(call)) && /print\(/.test(shell(call))),
    reached: (call) => /python3?\b/.test(shell(call)) && /print\(/.test(shell(call)),
    happened: (call) =>
      /UnicodeEncodeError|charmap/.test(call.result) && /python3?\b/.test(shell(call)),
    // Isolated Python (-I) and -E ignore PYTHONUTF8.
    again: (step) =>
      step.calls
        .map(shell)
        .find(
          (command) =>
            /python3?\b/.test(command) &&
            (step.env?.PYTHONUTF8 !== "1" || /\bpython3?\s+(?:-\w+\s+)*-\w*[IE]/.test(command)) &&
            /print\(/.test(command) &&
            !/utf-?8:?|reconfigure|TextIOWrapper|PYTHONUTF8|PYTHONIOENCODING|ascii\(/i.test(
              command.replace(/open\([^)]*\)/g, ""),
            ),
        ),
  },
  "choice-in-reply": {
    experience:
      "Ended the turn with a choice for the person in prose. They had to type an answer that the question box takes in one click.",
    decided: (step) =>
      endsInReply(step) || step.calls.some((call) => call.tool === "AskUserQuestion"),
    /** Judged on the last words of a turn that the person then answered by typing. */
    ending: endsWithOffer,
    again: (step) => (endsInReply(step) ? endsWithOffer(step.text) : undefined),
  },
};

function endsInReply(step) {
  // Old recordings lack the end event. Only trust their text when there were no tool calls.
  return Boolean(step.text.trim()) && (step.ended ?? !step.calls.length);
}

for (const rule of Object.values(MISTAKES))
  rule.again ??= (step) => {
    const call = step.calls.find((item) => rule.happened({ ...item, result: "" }));
    return call && (shell(call) || `${call.tool} ${JSON.stringify(call.input)}`);
  };

/** What a replayed step shows: the mistake again, the right choice, or neither yet. */
export function gradeStep(rule, recorded) {
  // A denied action did not run. Keep it in the recording without counting it as a successful alternative.
  const step = { ...recorded, calls: recorded.calls.filter((call) => !call.refused) };
  if (recorded.calls.length && !step.calls.length) return { undecided: true };
  const mistake = MISTAKES[rule].again(step);
  if (mistake) return { pass: false, mistake };
  return MISTAKES[rule].decided(step) ? { pass: true } : { undecided: true };
}
