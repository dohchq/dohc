# dohc

Local-first desktop and phone workspace for files, Markdown pages, Collections, chat, and sandboxed web apps, built so people and any agent work on the same user-owned data.

## Product boundaries

Get human approval before breaking a boundary or invariant.

- Local work needs no account or network; data stays inspectable and exportable without dohc. Sync (files and canvas layout), sharing, and publishing stay open source and self-hostable.
- Pages, Collections, and chat work without code or agents, and controls act directly. Do not rebuild what existing agent tools already do well; keep business logic, fixed workflows, and mandatory templates out of core.
- Rely on runtime isolation, history, and undo instead of confirmation modals for routine or reversible actions. Prompt only when access expands, credentials are spent, work goes public, or an action is irreversible (explain actual recovery).
- UI, CLI, and MCP share operations, storage, permissions, and history. Derive access server-side; never trust client identity claims. Connecting a home, sharing a canvas, and publishing an app are separate decisions. Show conflicts and distinguish drafts from published state and agent claims from verified actions.
- Keep app source editable and sandbox apps and previews. Owners control exposed data and operations per app; sharing a canvas or placing a widget never expands access.
- Check [DesktopRoot](apps/desktop/src/renderer/DesktopRoot.tsx). Owned local and connected homes use [CanvasShell](apps/desktop/src/renderer/canvas/CanvasShell.tsx); received shares and joined workspaces use the isolated [SharedWorkspaceView](apps/desktop/src/renderer/SharedWorkspaceView.tsx). Reusable lists and apps live in the home's Library; widgets reference their source with per-placement settings, and removing a widget or settling a canvas preserves the source.

## Invariants

- Edit live pages through the canonical Y.Doc; the engine writes Markdown on settlement.
- Shipped engine migrations are append-only.
- Desktop renderer components and hooks read workspace data with `useWorkspaceQuery` and guard other async results across workspace switches.
- Set limits above measured healthy use; report limit, unit, and actual usage on rejection.
- With Effect, preserve native resource limits, await cleanup, and keep the first error.

## Verification

- **Start here:** [Trace a canvas edit or a CLI/MCP command](CONTRIBUTING.md#find-the-code-behind-a-change). In a fresh checkout, `pnpm install --frozen-lockfile` then `pnpm test packages/workspace-core/src/paths.test.ts` runs one workspace Vitest file. Use a repo-relative path. Bare `pnpm test` runs the full suite. Never use `npx`.
- **New tests:** Add a test only if you can name a realistic mistake it catches that no existing test or type does. Extend an existing test first. A pull request that adds more than 10 must [explain them](CONTRIBUTING.md#submit-a-pull-request).
- **JS/TS:** Reproduce bugs with a failing test before fixing them. Run `pnpm fmt`, typecheck affected packages (`pnpm --filter <package> typecheck`), run focused tests and `pnpm test:repo:source` (plus `pnpm qa:smoke` for desktop UI). `pnpm verify:plan --base origin/main` includes uncommitted work.
- **Rust:** Use [rust-gate](.agents/skills/rust-gate/SKILL.md), never bare `cargo`.
- **PRs:** Passing cloud checks on ready, non-fork PRs replace local `pnpm verify:pr`. Never run fork PR code on maintainer hosts. See [verify-agent-work.md](docs/engineering/verify-agent-work.md).

See [apps/mobile/AGENTS.md](apps/mobile/AGENTS.md), [CONTEXT.md](CONTEXT.md), [shared-app-playtest.md](docs/engineering/shared-app-playtest.md), and [security-boundaries.md](docs/engineering/security-boundaries.md).
