# dohc

dohc is where people and their agents work together. Open a blank canvas, describe what you need and use what your agent builds. You can also work directly, bring existing work, share it and build on what others make. The work belongs to you. It stays useful when you switch agents, tools or devices. As agents improve, dohc should get more useful.

## Before building

Start with a real job. Compare the effort, including setup, corrections and handoff, with a folder and the same agent. Can existing tools already do it? Show the simpler way. If something breaks, build the smallest reusable capability that fixes it. Push back on proposals that make dohc worse.

Make the obvious action immediate. Respect intent already expressed, including the scope of saved decisions. Prefer isolation, explicit connections, history and undo to repeated prompts. Ask when access expands, credentials are spent, work goes public or consequences need a decision.

Use it yourself. The product should feel at least as good as the prototype. Check starting, recovering from mistakes and handing off without the original chat. Keep the job coherent across desktop, phone, sync and sharing. Remove obsolete steps, concepts and code.

## Desktop canvas

One private home, many [canvases](CONTEXT.md#desktop-canvas). Start immediately without setup. Keep the original mark, edge-to-edge dots, optional Focus, bottom tabs and New canvas, floating **+** for Library including Room, and **…** for widget actions.

- Create reusable lists and apps in the home’s Library. Keep existing sources in place. Widgets reference sources with per-placement settings. Placing one grants no access. Removal and settlement preserve sources. Conversations stay per canvas.
- Check [DesktopRoot](apps/desktop/src/renderer/DesktopRoot.tsx). Owned local and connected homes use [CanvasShell](apps/desktop/src/renderer/canvas/CanvasShell.tsx). Received shares and joined workspaces use the isolated [shared view](apps/desktop/src/renderer/SharedWorkspaceView.tsx).
- [Test](apps/desktop/e2e/verification-smoke.spec.ts) every path your change affects: existing work, creation from empty, switching and reopening. Verify support on each target before claiming it.

## Product boundaries

Get human approval before breaking a boundary or invariant.

- Local work needs no account or network. Keep data inspectable and exportable without dohc. Stay open source and fully self-hostable, including sync of files and layout, sharing and publishing.
- Pages, Collections and chat work without code or agents. Controls act directly. People choose agents and can take over mid-task. Keep business logic, fixed workflows and mandatory templates out of core.
- Connecting a home, sharing a canvas and publishing an app are separate decisions. Show conflicts, drafts versus published results, and reported versus verified actions.
- UI, CLI and MCP share operations, storage, permissions and history. Enforce ownership, isolation and sync at runtime. Derive access server-side, never from client identity claims.
- Keep app source editable. Sandbox apps and previews. Let recipients connect live apps to their work. Each owner controls exposed data and operations per app. Sharing a canvas cannot expand access.

## Invariants

- Edit live pages through the canonical Y.Doc. The engine writes Markdown on settlement.
- Desktop renderer components and hooks use `useWorkspaceQuery`. Guard other async results with tokens or cancellation across workspaces.
- Show undo. Warn before irreversible actions and explain actual recovery.
- Set limits above measured healthy use. Report limit, unit and usage on rejection.
- With Effect, preserve native limits, await cleanup and keep the first error.

## Make a change

- Isolate parallel changes in worktrees containing their dependencies. Check entry points. Hand off commit, verified action and gaps.
- Replace obsolete contracts and update callers, tests and docs together. Shipped engine migrations are append-only.
- Follow [verification](docs/engineering/verify-agent-work.md). Isolate builds, profiles and test data. Stop only your processes. Never run fork code on maintainer hosts.
- Reproduce bugs before fixing. Test observable behavior afterward. Wait for conditions. After your last edit, run `pnpm fmt` for JS/TS, then the final checks once: typecheck affected packages, focused tests and `pnpm test:repo:source`. Rerun what later edits or failures affect. Check risky or hard-to-reproduce changes as much as needed. Passing cloud checks on ready, non-fork PRs replace a local `pnpm verify:pr`. Use [rust-gate](.agents/skills/rust-gate/SKILL.md), never bare Cargo.

See [phone](apps/mobile/AGENTS.md), [terms](CONTEXT.md), [shared app playtest](docs/engineering/shared-app-playtest.md) and [security boundaries](docs/engineering/security-boundaries.md).
