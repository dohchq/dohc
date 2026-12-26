# Agent evals

Do our instructions, skills and tools stop the mistakes agents keep making here? This runs real Claude Code against mistakes from real work and counts how often each one happens. Change the instructions, run it again and compare.

Install Claude Code, Git, Bash, Python and Node.js. For subscription use, run `claude setup-token` and set `CLAUDE_CODE_OAUTH_TOKEN` privately in your shell. If your Claude settings already specify both `ANTHROPIC_BASE_URL` and `ANTHROPIC_AUTH_TOKEN`, that route takes precedence. Check where it sends requests and how it bills before running. No model calls run in CI.

## Two kinds of test

- **Replays** use your own saved Claude Code sessions. Each one stops just before a real mistake, swaps in the instructions you are testing, and asks for the next step. Nothing the agent asks for runs. Use these to measure a change: they keep the long history that leads to most mistakes.
- **Cases** are short made-up tasks in a made-up repository ([project](project)). The agent works to the end with a real shell, without permission prompts. Run them on a disposable host. Use these for hooks and settings, for rules that must keep holding (`guard`) and for ordinary work that a new rule could slow down (`control`).

A mistake can show up in a replay and never in its case, so a case that passes doesn't prove the mistake is gone.

## Try a change

```sh
cd tools/agent-evals
# 1. Copy everything an agent reads into one folder.
node run.mjs snapshot --out ../../.agent-artifacts/before
cp -r ../../.agent-artifacts/before ../../.agent-artifacts/after
# 2. Edit any file in `after`, such as project/AGENTS.md.
# 3. Find the mistakes in this computer's sessions, then replay them with both folders.
node run.mjs find --out ../../.agent-artifacts/replays.json
node run.mjs replay --replays ../../.agent-artifacts/replays.json --environment ../../.agent-artifacts/before --out ../../.agent-artifacts/run-before
node run.mjs replay --replays ../../.agent-artifacts/replays.json --environment ../../.agent-artifacts/after --against ../../.agent-artifacts/before --baseline ../../.agent-artifacts/run-before/results.jsonl --out ../../.agent-artifacts/run-after
# 4. On a disposable host, review the cases and environment before allowing shell commands.
node run.mjs run --allow-shell --environment ../../.agent-artifacts/after --out ../../.agent-artifacts/cases-after
```

Use a fresh output folder for each run. Read `summary.md` there. When an edit helps, make the same edit in the live file. To try one case first, add `--case two-short-hashes --samples 1 --concurrency 1` to the case command. The default is three samples and up to eight simultaneous Claude Code processes.

| In the folder | What the agent gets |
| --- | --- |
| `project/` | The repository's `AGENTS.md`, `CLAUDE.md`, skills and guides |
| `home/` | Your own `CLAUDE.md`, skills and Claude settings, if a sources file adds them |
| `system-prompt.md` | Text added to Claude Code's system prompt |
| `tools.json` | Names, descriptions and inputs of the stand-in tools |
| `environment.json` | Model and effort. Replays keep the effort of the session they came from |

[sources.json](sources.json) says which live files go where. To add your own files and cases, write another sources file and pass it with `--with`. Keep anything private there, outside this repository.

## Read the score

A replayed step is a **mistake**, **right**, or **something else first**, such as reading a file before deciding. The last kind counts as neither. Each rule's score is right ÷ (right + mistakes). The summary gives the mean across rules with decisions and the totals across attempts. Check both decision counts and mistakes when comparing runs.

- Compare the same replays with the same number of samples. Results vary from run to run, so use at least three samples and distrust small differences.
- Choose replays by whether the agent reached the decision, not by whether it got it wrong. Otherwise the second run looks better by chance.
- A replay is close to the real session, not identical. The model doesn't get back its earlier thinking, and a few of Claude Code's own notices differ.

After changing a rule in [mistakes.mjs](lib/mistakes.mjs), `node run.mjs regrade --out <folder>` refreshes the replay results and summary without asking the model again. Regrade the baseline first and pass its updated `--baseline <results.jsonl>` when you want the comparison. If a hook blocked the only action, the decision stays open. The saved sample retains the attempted command.

## Add a mistake

1. Find it in real sessions first, and count it. If you can't, don't add it.
2. For replays, add a rule to [mistakes.mjs](lib/mistakes.mjs). `happened` spots it in a saved session, `again` in a replayed step, and `decided` says whether the step got that far.
3. For a case, add a file to [cases](cases). Give it a `prompt`, a `mistake(run)` that looks at what the agent did, and a `missing(run)` that checks the work got done. Use made-up names and data.
4. Run `node --test agent-evals.test.mjs`.

## Safety

Cases run with no permission prompts. Each gets its own home, temp folder and repository, with stand-ins for `git push`, `gh`, `pnpm` and `cargo`, and a hook refuses commands that name other folders, stop other programs, start virtual machines or containers, or reach other computers. That is a guard against accidents, not a sandbox, so only run cases you have read.

Only use trusted sources, environments, sessions and cases. Hooks and case modules run as local code. Replays send the selected session history to the configured model. Inspect what you include, and keep credentials out of snapshots. Results contain session text. The examples put these files in the git-ignored `.agent-artifacts` folder. Don't commit or upload them.
