import { isSharedWithMePath } from "@dohc/workspace-core";
import { isLoopbackHostname } from "../security/loopback";
import type { SiteAuthority } from "./sitePackage";
import { errorMessage } from "./workspaceError";

// Case-insensitive for both the inline (--host=X) and separate-token
// (--host X) forms — a CLI flag parser is typically case-sensitive itself,
// so "--HOST" likely does nothing to a real tool, but that's exactly why
// treating it as a possible host bind is the safe direction: refusing a
// flag spelling that turns out to be inert costs nothing, while trusting
// it silently (on the chance some tool does accept it) would not.
const HOST_BIND_FLAG_PATTERN = /^(?:--host|--hostname|-H)(?:=(.*))?$/i;
const MAX_SHELL_NESTING_DEPTH = 3;

/**
 * Whether `candidate` (a workspace-relative path) falls within `authority`'s
 * bounds. A workspace-authority site excludes shared-with-me/ entirely — its
 * own files can never legitimately reference into someone else's share. A
 * share-authority site is confined to its own mount root.
 */
export function isPathAllowedForAuthority(authority: SiteAuthority, candidate: string): boolean {
  if (authority.kind === "workspace") return !isSharedWithMePath(candidate);
  return candidate === authority.mountRoot || candidate.startsWith(`${authority.mountRoot}/`);
}

export function splitCommandLine(commandLine: string): { command: string; args: string[] } {
  const tokens: string[] = [];
  let token = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;
  // Backslash is a POSIX shell escape, but on Windows it is the path
  // separator (cmd.exe has no backslash escaping), so a configured command
  // like `node "C:\ws\build.mjs"` must keep its backslashes literal there.
  const backslashEscapes = process.platform !== "win32";

  for (const char of commandLine.trim()) {
    if (escaped) {
      token += char;
      escaped = false;
      continue;
    }
    if (backslashEscapes && char === "\\") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (char === quote) {
        quote = null;
      } else {
        token += char;
      }
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    // Subshell grouping (`(HOST=0.0.0.0 vite)`), brace grouping
    // (`{ HOST=0.0.0.0 vite; }`), and command substitution (`$(...)`/
    // `` `...` ``) are shell constructs this tokenizer has no way to
    // decompose — `(` glues onto whatever token follows it, so
    // "(HOST=0.0.0.0" never matches the leading-assignment scan's
    // identifier-starting pattern, and the real command hidden inside
    // never gets validated at all. splitShellStatements only recognizes
    // statement separators, not constructs that wrap a whole statement —
    // there is no separator here for it to split on. Refuse outright, the
    // same stance this file already takes on a shape it cannot safely
    // parse (ENV_OPTIONS_UNVERIFIABLE, MAX_SHELL_NESTING_DEPTH).
    if (char === "(" || char === ")" || char === "{" || char === "}" || char === "`") {
      throw new Error(
        `App dev server command contains an unquoted "${char}", a shell grouping or command-substitution ` +
          `construct dohc cannot statically decompose to verify its loopback-only host binding: ${commandLine}`,
      );
    }
    if (/\s/.test(char)) {
      if (token) {
        tokens.push(token);
        token = "";
      }
      continue;
    }
    token += char;
  }

  if (escaped) token += "\\";
  if (quote) throw new Error("Command contains an unterminated quote.");
  if (token) tokens.push(token);
  const [command, ...args] = tokens;
  if (!command) throw new Error("Command cannot be empty.");
  return { command, args };
}

// splitCommandLine's contract is "the ONE command the real shell will run"
// — it has no concept of a shell's own statement separators, so a raw body
// with an unquoted `;`, `&&`, `||`, `&`, `|`, or newline tokenizes as if the
// whole thing were a single command. `export HOST=0.0.0.0; vite` would
// glue "HOST=0.0.0.0;" onto the args of a command named "export" — the
// loopback check below never reaches "vite", the command a real shell
// actually runs second, so a HOST rebind hidden behind an earlier,
// unrelated statement (`true && HOST=0.0.0.0 vite`) would go unvalidated.
// Splitting it into the statements a real shell would run and validating
// each one independently checks exactly what actually executes, without
// reimplementing full shell grammar (quoting and escaping still use
// splitCommandLine's own rules, applied per split segment) or over-refusing
// ordinary usage.
function splitShellStatements(commandLine: string): string[] {
  const statements: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;
  const backslashEscapes = process.platform !== "win32";
  const chars = [...commandLine];

  for (let index = 0; index < chars.length; index += 1) {
    const char = chars[index]!;
    if (escaped) {
      current += char;
      escaped = false;
      continue;
    }
    if (backslashEscapes && char === "\\") {
      current += char;
      escaped = true;
      continue;
    }
    if (quote) {
      current += char;
      if (char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      current += char;
      continue;
    }
    if (char === ";" || char === "\n" || char === "&" || char === "|") {
      // "&&"/"||" are one two-character operator, not two separate ones —
      // consume the repeated character too so it isn't re-scanned as the
      // start of its own (empty) statement.
      if (chars[index + 1] === char) index += 1;
      statements.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  statements.push(current);
  return statements
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}

interface HostBindCandidate {
  value: string;
  // Set to the flag token only when this candidate's value could not be
  // determined at all — the flag was the command's last token, or
  // immediately followed by what looks like another flag rather than a
  // value. Distinct from a genuinely empty INLINE value ("--host="), which
  // really does tell a real tool to bind however it treats an empty string
  // (commonly: all interfaces) — an unverifiable candidate must say it
  // could not verify the binding, not claim a specific one this scanner
  // never actually observed.
  unverifiableFlag?: string;
}

function explicitHostBinds(args: string[]): HostBindCandidate[] {
  const hosts: HostBindCandidate[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const match = HOST_BIND_FLAG_PATTERN.exec(args[index]!);
    if (!match) continue;
    if (match[1] !== undefined) {
      hosts.push({ value: match[1] });
      continue;
    }
    const next = args[index + 1];
    if (next && !next.startsWith("-")) {
      hosts.push({ value: next });
    } else {
      hosts.push({ value: "", unverifiableFlag: args[index]! });
    }
  }
  return hosts;
}

// `splitCommandLine` has no concept of shell env-var assignments — a
// leading `HOST=0.0.0.0 vite` tokenizes as command "HOST=0.0.0.0" with
// args ["vite"], which the flag-based check above never sees. npm's own
// script shell does honor a leading assignment, and a server that reads
// process.env.HOST/HOSTNAME (the conventional names many frameworks and
// custom servers use) binds every interface while still printing a
// loopback URL that satisfies startup detection. A shell allows several
// leading assignments before the real command (`NODE_ENV=production
// HOST=0.0.0.0 vite`) — HOST/HOSTNAME need not be first among them — so
// this walks the whole leading run of any `VAR=value` token, collecting
// only the host-named ones, and stops at the first token that isn't an
// assignment at all (the real command).
const ENV_ASSIGNMENT_PATTERN = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/;
const HOST_ENVIRONMENT_NAME = /^host(name)?$/i;

// GNU env's documented form is `env [OPTION]... [NAME=VALUE]... [COMMAND
// [arg]...]` — its OPTIONs can precede the assignments this scanner is
// looking for (`env -i HOST=0.0.0.0 vite`, `env -u FOO HOST=0.0.0.0 vite`).
// Each recognized option is skipped, along with the value token it takes,
// so the scan can still reach a HOST/HOSTNAME assignment that follows it.
const ENV_OPTIONS_WITHOUT_VALUE = new Set([
  "-i",
  "--ignore-environment",
  "-0",
  "--null",
  "-v",
  "--debug",
]);
const ENV_OPTIONS_WITH_VALUE = new Set(["-u", "--unset", "-C", "--chdir"]);
// -S/--split-string re-parses its own payload into further OPTIONs,
// NAME=VALUE assignments, and the command — using env(1)'s own splitting
// rules, which are not the same as shell quoting (its backslash escapes and
// quote handling differ). Treating it as an opaque value-carrying option
// (the way -u/-C are) would skip a HOST assignment hidden inside it
// entirely; reimplementing env's exact splitting risks a parity mismatch
// that hides one just as effectively. Refuse it instead, the same way an
// unrecognized option is refused below.
const ENV_OPTIONS_UNVERIFIABLE = new Set(["-S", "--split-string"]);

// Prefix wrappers this file refuses outright. This validator has no
// allowlist: every command not refused here has its args scanned by
// assertDirectHostBinds and, if it nests a shell or an env-style wrapper, is
// recursed into below. Each wrapper in this set runs an arbitrary wrapped
// command, which could carry a shell past validation, and this file cannot
// soundly verify it. What cannot be verified is not approved.
//
// - `nice`, `stdbuf`, `timeout`, `sudo`, `doas` each have a prefix-attached,
//   value-carrying option grammar (`nice -n <adjustment>`, `stdbuf -i/-o/-e
//   <size>`, `timeout -s/-k <duration>`, `sudo -u/-g <user>`, ...). Finding
//   where their options end and the wrapped command begins would mean
//   reimplementing it, the risk ENV_OPTIONS_UNVERIFIABLE declines for env's
//   -S/--split-string. `nohup` and `setsid` take next to no options, but a
//   small grammar does not change the risk.
// - `cross-env-shell` joins its remaining args into one shell command string
//   with a plain space join. This file already split those args, and an arg
//   that contained a space arrives here as one token, so rejoining loses the
//   boundary. Recursing into it as a shell body would verify a different
//   string than the one cross-env-shell runs.
// - `env-cmd`, `dotenv` load their environment assignments from a config
//   file this validator never reads, so no command-line token holds a
//   HOST/HOSTNAME assignment and nothing here can prove what environment the
//   wrapped command receives.
const PASSTHROUGH_WRAPPER_COMMAND_NAMES = new Set([
  "nice",
  "nohup",
  "stdbuf",
  "timeout",
  "setsid",
  "sudo",
  "doas",
  "cross-env-shell",
  "env-cmd",
  "dotenv",
]);

// `hosts` is every HOST/HOSTNAME value this scan found; `consumedThrough` is
// how far into `tokens` it got before stopping — for an env(1) wrapper,
// that's the index of the wrapped command itself (or tokens.length if the
// whole array was assignments/options with nothing left, or the scan
// stopped on export/declare/typeset/local, which never leave a wrapped
// command behind at all). Callers that need to know what comes after env's
// own options and assignments (see assertLoopbackOnlyDevServerCommandAtDepth's
// env-wrapped-shell recursion) read consumedThrough; callers that only need
// the collected hosts (assertDirectHostBinds) read .hosts.
interface HostEnvironmentAssignmentsResult {
  hosts: string[];
  consumedThrough: number;
}

function explicitHostEnvironmentAssignments(
  tokens: string[],
  isEnvWrapper: boolean,
): HostEnvironmentAssignmentsResult {
  const hosts: string[] = [];
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index]!;
    const assignment = ENV_ASSIGNMENT_PATTERN.exec(token);
    if (assignment) {
      const [, name, value] = assignment;
      if (name && HOST_ENVIRONMENT_NAME.test(name)) hosts.push(value ?? "");
      index += 1;
      continue;
    }
    // "export HOST=0.0.0.0" (its own split shell statement — see
    // splitShellStatements) persists an assignment into the current
    // shell's environment, the same way a bare prefix assignment sets one
    // for the next command — either way, a HOST/HOSTNAME value it sets
    // reaches this statement's own dev server command. export's own
    // grammar (`export [-fn] [name[=value] ...]`, per bash's own `help
    // export`) takes an ARBITRARY NUMBER of operands — it never runs a
    // following command at all, so every remaining token in this
    // statement belongs to it. `export KEEP HOST=0.0.0.0` validly
    // exports both — stopping at the first bare name ("KEEP") and
    // treating the rest as a separate command would miss HOST entirely.
    // A bare operand (no "=") just exports an already-set variable —
    // nothing new to check — but the scan must keep going past it to
    // reach a later operand's own assignment.
    if (!isEnvWrapper && token === "export") {
      index += 1;
      while (index < tokens.length) {
        const operandAssignment = ENV_ASSIGNMENT_PATTERN.exec(tokens[index]!);
        if (operandAssignment) {
          const [, name, value] = operandAssignment;
          if (name && HOST_ENVIRONMENT_NAME.test(name)) hosts.push(value ?? "");
        }
        index += 1;
      }
      continue;
    }
    // "declare -x HOST=0.0.0.0"/"typeset -x ..."/"local -x ..." export
    // the assignment to child processes exactly the same as a bare
    // "export" does — but plain declare/typeset/local (no -x) creates a
    // shell-local variable a child process never sees, so treating it as
    // exported would refuse a script that never actually rebinds
    // anything. These builtins take only short options (no long forms),
    // combinable in one token ("-rx") or given separately ("-r -x") —
    // scan every "-"-prefixed option token immediately after the keyword
    // for an "x" before deciding. Like export, they never run a
    // following command either — declare/typeset/local also take an
    // arbitrary number of name[=value] operands, so every remaining
    // token belongs to them too.
    if (!isEnvWrapper && (token === "declare" || token === "typeset" || token === "local")) {
      index += 1;
      let exported = false;
      while (index < tokens.length && /^-[A-Za-z]+$/.test(tokens[index]!)) {
        if (tokens[index]!.includes("x")) exported = true;
        index += 1;
      }
      while (index < tokens.length) {
        const operandAssignment = ENV_ASSIGNMENT_PATTERN.exec(tokens[index]!);
        if (exported && operandAssignment) {
          const [, name, value] = operandAssignment;
          if (name && HOST_ENVIRONMENT_NAME.test(name)) hosts.push(value ?? "");
        }
        index += 1;
      }
      continue;
    }
    // Outside an `env` wrapper the leading run is only ever assignments
    // (`HOST=0.0.0.0 vite`) — the first non-assignment token is the real
    // command, and there are no env OPTIONs to classify here.
    if (!isEnvWrapper) break;
    // env(1): a bare "-" has the same effect as -i (start with an empty
    // environment) and takes no value.
    if (token === "-") {
      index += 1;
      continue;
    }
    // "--" is the standard end-of-options marker: it consumes no value and
    // does not itself reset the environment (unlike "-"), it just says no
    // further env OPTIONs follow — the standard `NAME=VALUE`/command scan
    // resumes right after it either way, so it's handled the same as "-".
    if (token === "--") {
      index += 1;
      continue;
    }
    const longOptionName =
      token.startsWith("--") && token.includes("=") ? token.slice(0, token.indexOf("=")) : token;
    if (ENV_OPTIONS_WITHOUT_VALUE.has(longOptionName)) {
      index += 1;
      continue;
    }
    if (ENV_OPTIONS_WITH_VALUE.has(longOptionName)) {
      // "--unset=NAME" carries its value in the same token; "-u NAME" and
      // "--unset NAME" need the next token consumed too.
      index += token.includes("=") ? 1 : 2;
      continue;
    }
    if (ENV_OPTIONS_UNVERIFIABLE.has(longOptionName)) {
      throw new Error(
        `App dev server command uses "env ${longOptionName}", whose payload dohc cannot statically re-split, so its loopback-only host binding cannot be verified: ${token}`,
      );
    }
    // A token that isn't "-"-prefixed is the wrapped command itself — the
    // leading run of options and assignments is over.
    if (!token.startsWith("-")) break;
    // Anything else "-"-prefixed is an env option this scanner does not
    // recognize. We cannot prove what environment — and therefore what
    // host binding — the wrapped command receives, so refuse rather than
    // silently skip past it.
    throw new Error(
      `App dev server command uses an unrecognized "env" option, so its loopback-only host binding cannot be verified: ${token}`,
    );
  }
  return { hosts, consumedThrough: index };
}

// cross-env's documented form is `cross-env [NAME=VALUE]... COMMAND
// [arg]...` — no OPTIONs of its own, just the same leading-assignments-then-
// command shape env(1) has. explicitHostEnvironmentAssignments's env-wrapper
// scan already treats an unrecognized "-"-prefixed token as an unverifiable
// option and refuses rather than skip it (see ENV_OPTIONS_UNVERIFIABLE and
// the "unrecognized env option" throw below) — cross-env has no such tokens
// in its own grammar, so reusing the identical scan is exactly as sound for
// it as it is for env, with no extra cases to add.
function isEnvStyleWrapper(commandName: string | undefined): boolean {
  return commandName === "env" || commandName === "cross-env";
}

function assertDirectHostBinds(command: string, args: string[]): void {
  const commandName = command.replaceAll("\\", "/").split("/").at(-1)?.toLowerCase();
  // Env/env-style assignments (HOST=, --host=) always carry a determinate
  // value, even an empty one — there is no "flag with no value" case for
  // them the way a separate-token flag has, so they map straight onto
  // HostBindCandidate with no unverifiableFlag.
  const hosts: HostBindCandidate[] = [
    ...explicitHostBinds(args),
    ...explicitHostEnvironmentAssignments([command, ...args], false).hosts.map((value) => ({
      value,
    })),
    // env/cross-env each set every leading assignment before running the
    // wrapped command, so the same assignments matter here too, just one
    // token later since the wrapper's own name isn't one — and env's own
    // OPTIONs (cross-env has none) may precede them.
    ...(isEnvStyleWrapper(commandName)
      ? explicitHostEnvironmentAssignments(args, true).hosts.map((value) => ({ value }))
      : []),
  ];
  for (const { value: host, unverifiableFlag } of hosts) {
    if (unverifiableFlag) {
      throw new Error(
        `App dev server command uses "${unverifiableFlag}" without a value dohc can read, so its loopback-only host binding cannot be verified: ${[
          command,
          ...args,
        ].join(" ")}`,
      );
    }
    if (host !== "" && isLoopbackHostname(host)) continue;
    const displayHost = host === "" ? "all interfaces" : host;
    throw new Error(
      `App dev server command must bind to a loopback host, not ${displayHost}: ${[
        command,
        ...args,
      ].join(" ")}`,
    );
  }
}

function nestedShellCommand(command: string, args: string[]): string | null {
  const name = command.replaceAll("\\", "/").split("/").at(-1)?.toLowerCase();
  let flagIndex = -1;
  if (name === "sh" || name === "bash" || name === "zsh" || name === "dash") {
    flagIndex = args.findIndex((arg) => /^-[A-Za-z]+$/.test(arg) && arg.includes("c"));
  } else if (name === "cmd" || name === "cmd.exe") {
    flagIndex = args.findIndex((arg) => arg.toLowerCase() === "/c");
  } else if (name === "powershell" || name === "powershell.exe" || name === "pwsh") {
    flagIndex = args.findIndex((arg) => arg.toLowerCase() === "-command");
  }
  return flagIndex >= 0 ? (args[flagIndex + 1] ?? null) : null;
}

// What env(1) (or cross-env, same shape) actually runs, once its own
// OPTIONs and NAME=VALUE assignments are consumed — `env sh -c 'HOST=0.0.0.0
// vite'` looks like a completely unrecognized command to nestedShellCommand,
// which only ever switches on the command it's given ("env" here), never on
// what that command goes on to run. Without this, a shell (or any further
// wrapper) env/cross-env wraps is never validated at all: assertDirectHostBinds
// only checks the wrapper's OWN leading assignments, and nestedShellCommand's
// plain name switch has nothing named "env" or "cross-env" in it.
// explicitHostEnvironmentAssignments already walks past every OPTION/
// assignment either wrapper accepts to find exactly this boundary;
// consumedThrough IS the wrapped command's index.
function envWrappedCommand(
  command: string,
  args: string[],
): { command: string; args: string[] } | null {
  const commandName = command.replaceAll("\\", "/").split("/").at(-1)?.toLowerCase();
  if (!isEnvStyleWrapper(commandName)) return null;
  const { consumedThrough } = explicitHostEnvironmentAssignments(args, true);
  const wrapped = args[consumedThrough];
  if (wrapped === undefined) return null;
  return { command: wrapped, args: args.slice(consumedThrough + 1) };
}

function assertLoopbackOnlyDevServerCommandAtDepth(
  command: string,
  args: string[],
  shellDepth: number,
): void {
  const commandName = command.replaceAll("\\", "/").split("/").at(-1)?.toLowerCase();
  if (commandName && PASSTHROUGH_WRAPPER_COMMAND_NAMES.has(commandName)) {
    throw new Error(
      `App dev server command uses "${commandName}", whose own wrapped command dohc cannot statically ` +
        `re-parse to verify its loopback-only host binding: ${[command, ...args].join(" ")}`,
    );
  }
  assertDirectHostBinds(command, args);
  const nested = nestedShellCommand(command, args);
  // env's own leading options/assignments were already checked by
  // assertDirectHostBinds above — only relevant here when this command
  // ISN'T itself sh/cmd/powershell (env never is).
  const wrappedByEnv = nested === null ? envWrappedCommand(command, args) : null;
  if (nested === null && wrappedByEnv === null) return;
  if (shellDepth >= MAX_SHELL_NESTING_DEPTH) {
    throw new Error(
      "App dev server command could not statically validate the nested shell command " +
        "for the loopback-only constraint because it exceeds " +
        String(MAX_SHELL_NESTING_DEPTH) +
        " shell levels.",
    );
  }
  if (wrappedByEnv) {
    // Recurse through the whole validator (not just a raw string re-split
    // the way the nested-shell-statement case below needs) — an env-
    // wrapped shell (env sh -c "...", env -i bash -c "...", a nested `env
    // env ...`, ...) gets exactly the treatment a bare invocation of that
    // same wrapped command would, at the next shell depth.
    assertLoopbackOnlyDevServerCommandAtDepth(
      wrappedByEnv.command,
      wrappedByEnv.args,
      shellDepth + 1,
    );
    return;
  }
  if (nested === null) return;
  // The nested body is itself a real shell command line — `sh -c 'true &&
  // HOST=0.0.0.0 vite'` genuinely runs two statements, not one — so each
  // statement is parsed and validated (recursively, in case a split
  // statement is itself another shell wrapper).
  for (const statement of splitShellStatements(nested)) {
    let parsed: ReturnType<typeof splitCommandLine>;
    try {
      parsed = splitCommandLine(statement);
    } catch (error) {
      const reason = errorMessage(error);
      throw new Error(
        "App dev server command could not statically validate the nested shell command " +
          "for the loopback-only constraint: " +
          reason,
      );
    }
    assertLoopbackOnlyDevServerCommandAtDepth(parsed.command, parsed.args, shellDepth + 1);
  }
}

export function assertLoopbackOnlyDevServerCommand(command: string, args: string[]): void {
  assertLoopbackOnlyDevServerCommandAtDepth(command, args, 0);
}
