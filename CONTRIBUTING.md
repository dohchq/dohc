# Contributing to dohc

dohc is still in development and has one maintainer. Contributions are limited for now.

## What we're accepting

- Small bug fixes, with a test that fails before the fix and passes afterward.
- Small reliability or performance fixes, with measurements that show the improvement.
- Documentation corrections.

We're not accepting pull requests for new features, large changes, refactors, rewrites, new dependencies, or new tooling.

For feature ideas, read [what dohc is trying to build](AGENTS.md#product-boundaries), then start a [Discussion](https://github.com/dohchq/dohc/discussions) before writing code.

## Report a bug

Use [GitHub Issues](https://github.com/dohchq/dohc/issues) for bugs only. Include reproduction steps, expected and actual results, your operating system, and the dohc version or commit.

For security vulnerabilities, follow [SECURITY.md](SECURITY.md) instead of opening a public issue.

## Run one test

From a fresh checkout, use Node.js 24.16 or newer and pnpm 11.20.0. On Windows, put PowerShell 7 (`pwsh.exe`) on `PATH`. This example needs no Rust build, database or running desktop.

```sh
pnpm install --frozen-lockfile
pnpm test packages/workspace-core/src/paths.test.ts
pnpm --filter @dohc/workspace-core typecheck
```

Replace the path with a workspace Vitest file. Bare `pnpm test` runs the full suite. See [verification](docs/engineering/verify-agent-work.md) for other runners, desktop setup and checks before a PR.

## Find the code behind a change

- **A canvas edit disappears on reopen.** Start with [useCanvasLayouts](apps/desktop/src/renderer/canvas/useCanvasLayouts.ts) for drafts and recovery. Follow `saveCanvas` into [canvasStore](apps/desktop/src/renderer/canvas/canvasStore.ts) and `mergeLayout` into the [shared layout contract](packages/workspace-contracts/src/canvas.ts). [The hook tests](apps/desktop/src/renderer/canvas/useCanvasLayouts.test.tsx) exercise switches and pending saves.
- **A desktop call rejects the input.** Search for its method name in [desktop IPC](apps/desktop/src/ipc). For example, [agentThreads.ts](apps/desktop/src/ipc/contracts/agentThreads.ts) defines the payload, result and guard for `answerCanvasThreadQuestion`. Follow the method into [canvasThreads.ts](apps/desktop/src/agentThreads/canvasThreads.ts). Import schemas directly from their feature module. Register new tables in [operationTables.ts](apps/desktop/src/ipc/operationTables.ts).
- **A command gives the wrong answer.** Search for its public name. For example, `git grep -n -F dohc_links_in -- packages/workspace-contracts` finds the [declaration](packages/workspace-contracts/src/linksDeclarations.ts) shared by MCP, `links in` and desktop IPC. Search for `linksIn:` in [main.ts](apps/desktop/src/main.ts) to find [the reader](apps/desktop/src/workspaces/workspaceLinks.ts) and [its tests](apps/desktop/src/workspaces/workspaceLinks.test.ts).

After adding or changing an operation declaration, run `pnpm write:operation-pins` and review the diff. Removing a declaration leaves its entries for you to remove. Check exposure on [desktop](apps/desktop/src/ipc/capabilityExposure.test.ts) and [MCP](packages/mcp/src/capabilityExposure.test.ts).

## Submit a pull request

Read [AGENTS.md](AGENTS.md) for product boundaries and development rules. Follow the [setup and verification guide](docs/engineering/verify-agent-work.md).

PR checks run automatically for ready branches in this repository, on GitHub's runners.
They don't run automatically for forks. Include your local results on fork PRs. Maintainers must use an isolated environment away from maintainer hosts to run fork code.

- Keep each pull request focused on one change. Explain the problem and the fix.
- Add a test only if you can name a realistic mistake it catches that no existing test or type does. Extend an existing test first. Test each outcome once, at the cheapest level that can catch the mistake. Bug fixes keep the test that failed before the fix. A purely visual fix needs before and after screenshots, not a test.
- When a pull request adds over 10 more tests than it removes, add a `## New tests` section to its description. For each group, name the mistake it catches. PR checks fail without it. Reviewers try to cut the list.
- Tests must wait for the expected condition, not a fixed delay.
- Run the relevant checks and include their commands and results.
- For UI changes, include before and after screenshots. Include a short video if motion or interaction changes.

For Rust changes, follow the [Rust verification instructions](.agents/skills/rust-gate/SKILL.md) instead of running Cargo directly. All required checks must pass before a pull request can merge.

The maintainer cannot promise to review or accept every submission. Large pull requests may be closed without review.

Agent-written contributions follow the same rules. Name the model or agent used. You are responsible for understanding and checking every change.

## Contributor license agreement

Each contributor must accept the [CLA](CLA.md) before merging. You keep ownership and allow the project owner to relicense your contributions, including commercially. Existing license grants remain valid under their terms.

CLA Assistant handles signing. When you open your first pull request, it comments with a link to the agreement. Open the link and sign with your GitHub account. If you sign for a legal entity, name the entity in the form before you sign. Signing for an entity confirms that you're authorized to sign for it. The pull request's CLA check passes once you've signed. You sign each version of the agreement once. If the agreement changes, CLA Assistant asks you to sign again on your next pull request.

If your employer has rights to your contribution, check section 4 of the agreement before submitting it.
