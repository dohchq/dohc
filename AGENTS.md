# dohc

dohc is a local-first desktop and phone app in early alpha. People and agents work on files, pages, Collections, chats, and web apps in one workspace folder.

## Product boundaries

Get human approval before breaking a boundary or invariant.

- Local work needs no account or network. Keep data inspectable and exportable without dohc.
- Pages, Collections, and chat work without code or agents. Controls perform their named action without opening an agent prompt. Keep fixed workflows, mandatory templates, and business apps out of the core. Users choose their agents.
- Route UI, CLI, and MCP through one operation with the same storage, permissions, and history. Enforce ownership, sync, and isolation in the runtime. Derive access server-side. Never trust client-supplied identity.
- Keep app source editable. Sandbox apps and previews. Design the contract so apps cannot request unexposed data or capabilities.

## Invariants

- Edit live pages through the canonical Y.Doc. The engine writes Markdown on settlement.
- In desktop renderer components and hooks, read workspace data with `useWorkspaceQuery`. Guard other async results with a token or abort signal so workspace A cannot repaint B.
- Make undo visible. Warn before irreversible actions and state the actual recovery path.
- Set limits above measured healthy use. Report the limit, unit, and actual usage on rejection.
- With Effect, preserve native resource limits, await cleanup, and keep the first error.

## Make a change

- Replace obsolete internal contracts, updating callers, tests, and docs together. Remove dead paths and fallbacks. Shipped engine migrations are append-only.
- Follow the [verification guide](docs/engineering/verify-agent-work.md) for setup, desktop QA, and PRs. Isolate your worktree, build, profile, and disposable workspace. Stop only processes you started. Never run fork PR code on maintainer hosts.
- Show a failing check before fixing a bug and a pass afterward. Test observable behavior. Wait for conditions instead of sleeping.
- Typecheck affected packages and run focused tests. Format JS and TS with `pnpm fmt`. Run `pnpm test:repo:source`, which includes lint and format checks.
- Use [rust-gate](.agents/skills/rust-gate/SKILL.md) for Rust checks. Never run bare Cargo.

## Read when relevant

- [Phone app](apps/mobile/AGENTS.md)
- [UI, copy, and error placement](.agents/skills/dohc-interface/SKILL.md)
- [Prose and comments](.agents/skills/dohc-writing/SKILL.md) and [product terms](CONTEXT.md)
- [Sign-in, sharing, sandboxing, and publishing](docs/engineering/security-boundaries.md)
