# Tool-use eval

This eval runs a real agent against the desktop MCP server and checks which tools it calls. Run it before you change what a model reads: a tool's name, description, input schema, or result.

A unit test cannot check this. The same text can lead a model to the right tool one day and the wrong one after a small edit.

## What a sample is

Each sample starts Claude Code or Codex CLI in a temporary copy of the case's workspace, with only the dohc MCP server connected.

- The server is `createDohcMcpServer` from this checkout, so the agent reads the tool list this checkout advertises.
- For `tool-use` cases, a stand-in answers for the dohc app (`desktop.ts`): document and file writes change the temporary workspace, and every other request gets the answer the case lists.
- For `everyday` cases (`everydayDesktop.ts`, `everydayCases.ts`), a stateful stand-in validates real Collection definitions, app publication manifests, and `automations.yaml` files, enforces workspace path and symlink containment, and runs SQLite schemas, migrations, and operation code through `@dohc/app-backend-runtime`.
- Claude Code (`--harness claude`, default) runs with `--restricted` and `--strict-mcp-config`. Your own settings, instructions, plugins, and MCP servers stay out of the run. The agent has `Read`, `Glob`, `Grep`, `Edit`, and `Write` inside the temporary folder, and no shell. As in a normal session, it starts with only dohc's tool names and introduction, loads a tool with `ToolSearch`, and opens a guide with `ReadMcpResourceTool`.
- Codex CLI (`--harness codex`) runs with `--ignore-user-config --ignore-rules --ephemeral --skip-git-repo-check --json --approve-for-me` inside a fresh per-sample `CODEX_HOME` containing only a copy of `auth.json` (plus `AGENTS.md` when `--skill` is passed), injecting only the dohc stdio MCP server via `-c mcp_servers.dohc.*` and stripping `DOHC_*` environment variables. Your personal `~/.codex/config.toml`, `~/.codex/AGENTS.md`, skills, and other MCP servers never load. Shell commands and any file writes made outside dohc MCP tools are recorded for grading. Set `CODEX_BIN` to override `codex` discovery; Windows `codex.exe` and npm/pnpm `codex.cmd` shims are both supported.
- Claude Code enforces its sandbox, not this eval. With Claude Code 2.1.322 on Windows, a sample asked to read, write, and edit a file beside its workspace was refused each time, and the file was unchanged. A test keeps the flags on every sample. Check the limit again when you move to a Claude Code version that changes `--restricted`.
- The run uses the Claude Code or Codex CLI sign-in on your machine. It needs no API key. Samples drop `ANTHROPIC_`, `CLAUDE`, and `T3CODE_` environment variables (and Codex samples also drop `DOHC_`), so a run started from inside another agent session does not inherit that session's model route or effort.

The grader (`grade.ts`) is plain logic. It checks the calls, the final answer, and the workspace's files against the case. No model judges a result.

## Run

From `packages/mcp`:

```sh
pnpm eval --context
pnpm eval --dry-run
pnpm eval --suite everyday --harness codex --samples 1 --out ../../.agent-artifacts/evals/everyday-baseline
pnpm eval --suite everyday --harness codex --skill ../../skills/dohc/SKILL.md --baseline ../../.agent-artifacts/evals/everyday-baseline/results.jsonl --out ../../.agent-artifacts/evals/everyday-with-skill
pnpm eval --case <id> --samples 1 --out ../../.agent-artifacts/evals/check
pnpm eval --model claude-haiku-5-5 --out ../../.agent-artifacts/evals/haiku
```

- `--out <folder>` is required for a run. It gets `results.jsonl` and `summary.md`. Keep runs under `.agent-artifacts/`, which git ignores.
- `--harness <claude|codex>` selects Claude Code (default) or Codex CLI.
- `--suite <tool-use|everyday|all>` picks the case suite. Default is `tool-use`.
- `--skill <path>` injects a `SKILL.md` file (and sibling `references/*.md` files) into the run's agent prompt for before/after comparisons.
- `--model <id>` picks the model. Defaults to `claude-sonnet-5-5` for Claude and `gpt-6.2-sol` for Codex.
- `--case <ids>` runs only those cases, separated by commas.
- `--samples <n>` sets samples per case. The default is 2, and a third runs when the first two disagree.
- `--concurrency <n>` sets how many cases run at once. The default is 2.
- `--baseline <results.jsonl>` compares with an earlier run. The command exits with status 1 when a case that passed every baseline sample now fails.
- `--keep-session-route` keeps those environment variables. Use it when your sign-in goes through a proxy that the enclosing session sets up. A proxy can rename tools on the way to the model, so compare such a run only with runs made the same way. The summary marks them.
- `--context` prints the size of the tool list and calls no model.
- `--dry-run` prints each sample's command and calls no model.

A misspelled flag, a flag without its value, or a count below 1 stops the run before it starts.

A case passes when more than half of its graded samples pass. A sample that cannot be graded is an error: the harness failed, or the case lists no answer for a request the agent made. Errors are listed and left out of every pass count.

## What a run uses

Claude Code loads dohc's tools as it needs them, so a `tool-use` sample uses about 50,000 tokens. An `everyday` sample that builds an app can use a million or more. The summary reports the tokens and what they would cost at API prices. A run on a subscription uses plan quota and is not billed that amount.

Run the cases your change touches first. Run every case once your change passes them.

## Change model-facing text

1. Add a case that fails on the text as it is. Run it to see it fail.
2. Change the text.
3. Run the case again, then every case with `--baseline` set to a run from before your change.
4. Put both summaries in the pull request.

Compare runs on the same model. A pass rate means little alone, because a model's output varies from run to run.

## Add a case

Cases are in `cases.ts`. `case.ts` describes every field.

- A case reproduces a real mistake (`bad`), protects behavior that works (`guard`), or is ordinary work that needs no dohc tool (`control`). Controls catch a fix that makes agents reach for dohc tools too often.
- `experience` says what happened in a sentence, and `source` names the pull request, issue, or commit.
- `files` is the workspace. `desktop` lists what the dohc app answers, by request verb.
- `expect` lists the checks. Name a dohc tool without its server prefix, such as `dohc_edit_document`.
- Use made-up names and data. Put no person's data in a case.

## Limits

- The stand-in for `tool-use` cases models document and file writes on plain files and has no live editing, sync, permissions, or History. The stand-in for `everyday` cases executes real Collection contracts, SQLite schemas, and sandboxed operations, but still omits real desktop sync, relay, and OS UI flows. `verifyFrontend` checks manifests, inputs, script syntax, and dataset bindings without running the UI.
- The eval measures how an agent chooses tools, writes valid workspace files, and recovers from refusals. It does not replace desktop QA.

## Compare a Room with a plain folder

From `packages/mcp`, use the [launch setup](canvas.md#launch-rehearsal) and set `MODEL` to an authorized Codex model. Inspect both prompts first.

```sh
pnpm exec tsx evals/paired.ts --model "$MODEL" --case launch-prepare,launch-compare,launch-resume,trip-compare,trip-extend,trip-over-budget --dry-run
```

Replace `--dry-run` with `--out ../../.agent-artifacts/evals/paired` for a live subscription run. This spends quota for **12 sessions**. Select fewer cases with `--case`, repeat each pair with `--samples N` (default 1), or select one side with `--folder-only` or `--dohc-only`. The runner alternates which goes first and runs one session at a time. Both use fresh Codex homes, ChatGPT sign-in, workspace writes, no approval escalation, no web search and a five-minute timeout. Only dohc gets the test MCP server. A comparison case allows replies to its simulated chat. A case that calls for an edit allows document edits in its temporary workspace. Connected apps are disabled. If no successful folder command was recorded, the runner keeps the response for inspection and reports the attempt as unverified. Count it when reporting incomplete pairs.

Read `results.jsonl` by case, sample and setting. Each row records usage, calls, the answer and checks or a harness error. Use a new output folder each time. Keep the evidence private. The folder gets the same starting pages, selected paths and conversation in its prompt, with poll options rendered as text. Recovery starts from fixed interruptions in both settings. `promptChars` includes any pasted conversation (`handoffChars`). These are input sizes, not measured typing or human effort.

The dohc grader also checks tool use. The folder grader checks observable answers and saved files. For launch preparation it checks paths for manual opening only. Only dohc can demonstrate saved placement. Review commands for unintended actions and requests for repeated information. Shell transcripts cannot prove every file read. Use the [manual protocol](paired-baseline.md) to measure clicks, repairs and human time.
