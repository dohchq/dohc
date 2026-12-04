# dohc

dohc is a local-first desktop app, phone app, and runtime for personal apps. People and their agents work on files, pages, Collections, chats, and source-backed web apps inside one workspace folder. Early alpha; no external users yet.

## Product boundaries

- **Local first and user owned.** Local work needs no account or network. Keep data inspectable and exportable without dohc.
- **Useful without apps or agents.** Routine work in pages, Collections, and chat requires no programming or agent. Controls perform their named action; never open an agent prompt from a control.
- **Built for humans and agents.** Route UI, CLI, and MCP actions through one shared operation with the same storage, permissions, and history.
- **Strict foundation, free workflow.** Enforce ownership, identity, permissions, sync, history, and isolation in the runtime; never ship fixed workflows, mandatory templates, or hardcoded business apps.
- **No backward compatibility.** Replace obsolete internal contracts and update callers, tests, and docs together. Remove dead paths and fallbacks. Shipped engine migrations are append-only.

## Non-checkable invariants

- **Server derives authorization.** Never trust client-supplied identity.
- **Sandbox apps and previews.** Grant explicit data and capabilities; make requesting unexposed data impossible in the contract.
- **Live Y.Doc is canonical.** The engine writes Markdown on settlement.
- **Workspace switch safety.** Read workspace data in renderer components/hooks via `useWorkspaceQuery`. Guard any other async result with a request token or abort signal so workspace A never repaints workspace B.
- **Error routing and recovery.** Show whole-workspace failures as a top bar; other failures go to bottom-right toasts and Notices with Try again and copy (or in-place for a control's own input or open dialog). Give reversible changes an undo path; warn with the real recovery path before irreversible actions.
- **Measure before adding limits.** Set limits above healthy use; rejection errors name the limit, unit, and actual usage.
- **Effect cleanup.** In main/services/Node packages using Effect, preserve native resource limits, wait for owned resources to close, and report the first error rather than a cleanup error.

## Workflow & verification

- Work in an isolated worktree, profile, and disposable workspace; stop only PIDs you started. Never run fork PR code on maintainer hosts.
- Run package `typecheck` and focused tests while editing, plus `pnpm lint`, `pnpm fmt`, and `pnpm test:repo:source`. Never run bare `cargo` (use the `rust-gate` skill).
- Test observable behavior without sleeps; write fail-first tests for bug fixes.

## Read when relevant

- UI copy, controls, or surfaces: [.agents/skills/dohc-interface/SKILL.md](.agents/skills/dohc-interface/SKILL.md)
- Prose or comments: [.agents/skills/dohc-writing/SKILL.md](.agents/skills/dohc-writing/SKILL.md)
- Phone app: [apps/mobile/AGENTS.md](apps/mobile/AGENTS.md)
- Canonical terms: [CONTEXT.md](CONTEXT.md)
- Sign-in, sharing, sandboxes, publishing: [docs/engineering/security-boundaries.md](docs/engineering/security-boundaries.md)
