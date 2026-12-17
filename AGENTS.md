# dohc

dohc is a local-first desktop and phone app in early alpha. People and their agents use files, pages, records, conversations and small web apps together.

dohc is where work from different tools comes together. When a tool gets better, people should be able to do more with the same work in dohc. Keep that work in their hands, with its history, permissions and context intact when they switch tools or hand it to someone else.

## Before adding a feature

First ask what a person or their agent can already do with dohc and the tools they use. If a proposal repeats what one of those tools does well or adds needless complexity, push back before building. Show the simpler way to do the job with the tools at hand.

Trace the handoff in both directions. What work has the person allowed the tool to use? What can someone else pick up in dohc afterward? If a file, link or existing operation is enough, use it. Otherwise name the step that fails and propose the smallest capability dohc needs to make it work.

For example, let someone answer a question in dohc and send the answer back to the T3 Code thread that asked it. T3 Code runs the thread. For a new tool like Skydive, ask what someone would bring back to a canvas and how a teammate could use it without opening the original session.

Apply the same test to a freeform builder as to a fixed workflow. Let an agent find canvases it can access and link to their work. The agent can use those links to build a project dashboard. People should still be able to follow the links and use the dashboard without running an agent.

## Desktop canvas

The desktop direction is one private home with many canvases. Someone starting with a blank canvas should be able to do useful work immediately, without an account, an agent or a setup wizard. Use the [canvas vocabulary](CONTEXT.md#desktop-canvas) for this experience.

- Build for reuse. A seller can place the same stock list on Shop and Print fair. A sale at the fair updates both views, while each canvas keeps its own conversation. Keep the shop logic in the [sample app](examples/stock-orders/README.md).
- A widget points to its source. Keep view settings per placement. Removing a widget or settling a canvas preserves the source. Create reusable lists and apps in the home’s Library, outside individual canvas folders. Keep existing sources in place. Placing a widget grants no access.
- Keep the original dohc mark, edge-to-edge dotted surface and optional Focus mode. Put canvas tabs and New canvas at the bottom. Use the floating **+** for the visual Library, including Room. Put widget actions in **…**.
- Check the [desktop entry point](apps/desktop/src/renderer/DesktopRoot.tsx) before editing. The [canvas shell](apps/desktop/src/renderer/canvas/CanvasShell.tsx) is the desktop for owned local and connected homes. Received shares and joined workspaces open in the isolated [shared view](apps/desktop/src/renderer/SharedWorkspaceView.tsx) and never as trusted private homes.
- Launch normally from dev, tests, packages, and `pnpm qa:preview` with no shell flag. The [canvas smoke test](apps/desktop/e2e/verification-smoke.spec.ts) runs against the default desktop in an isolated profile. Verify changes with existing work and, for creation flows, from an empty home. Check switching and reopening where state matters.

Design sync for ordinary files as well as the canvas layout. Self-hosting and dohc Drive should offer the same capabilities. Drive handles server operations. Connecting a home, inviting someone to a canvas and publishing an app are separate decisions. Verify support on the target surface before describing it as available.

## Design for handoff

Start with a concrete job. Let people do it directly, delegate it to their agent, or take over partway through. Compare the human effort with using a folder and the same agent. Include setup, review, corrections, and handoff.

- Let people switch agents without moving their work. Check that another person or agent with access can continue with the same files, records, and approved actions without copying data or reading the original chat.
- Design sharing so recipients can connect another owner's live app to their own work and build on it. Each owner controls which data and actions they expose. Sharing a canvas alone must never expand those permissions.
- Preserve decisions people explicitly ask to keep, within the scope they chose. Show conflicts. Moving one shift does not set a weekly rule.
- Make it easy to see what changed and what still needs a decision. Distinguish a draft from a published result and an agent's report from an action dohc can verify.

## Keep work seamless

Ask your agent to build something. It builds it. You use it. If dohc needs more babysitting than a folder and the same agent, the design is wrong.

- **Enforce safety in the runtime, not with pop-ups.** Mandatory review screens, checkboxes, and confirmation dialogs train people to click through without reading, weakening the rare moments when a decision truly matters. Rely on isolation, explicit connections, history, and undo instead of blocking routine or reversible actions.
- **Trust the intent a person already expressed.** Asking an agent to build or update an app or list, opening your own folder, or accepting a collaborator's invitation already carries intent. Let apps, lists, and automations evolve freely inside their existing boundaries without asking again on every edit. Prompt only when access widens, reaches another person's private data, spends credentials, or publishes externally.
- **Do not second-guess the user's agent.** People already choose how much freedom to give their agents. Never hobble dohc's own Room or connected agents with duplicate permission prompts, extra autonomy modes, or artificial walls that force manual handoffs for routine work.
- **Protect people from each other, not from themselves.** Someone's own local and synced homes should feel effortless and hands-free. Draw firm boundaries where one person's change could affect another person's private records, secrets, or accounts—never punish people for syncing their own devices.

## Product boundaries

Get human approval before breaking a boundary or invariant.

- Local work needs no account or network. Keep data inspectable and exportable without dohc.
- Keep dohc open source and fully self-hostable, including sync, sharing, and app publishing.
- Pages, Collections, and chat work without code or agents. Controls perform their named action without opening an agent prompt. Keep fixed workflows, mandatory templates, and business apps out of the core. Users choose their agents.
- Route UI, CLI, and MCP through one operation with the same storage, permissions, and history. Enforce ownership, sync, and isolation in the runtime. Derive access server-side. Never trust client-supplied identity.
- Keep app source editable. Let apps work on the same records through operations approved for each app. Sandbox apps and previews. Design the contract so apps cannot request unexposed data or capabilities.

## Invariants

- Edit live pages through the canonical Y.Doc. The engine writes Markdown on settlement.
- In desktop renderer components and hooks, read workspace data with `useWorkspaceQuery`. Guard other async results with a token or abort signal so workspace A cannot repaint B.
- Make undo visible. Warn before irreversible actions and state the actual recovery path.
- Set limits above measured healthy use. Report the limit, unit, and actual usage on rejection.
- With Effect, preserve native resource limits, await cleanup, and keep the first error.

## Make a change

- For parallel work, start each independent change in its own worktree from a commit containing its dependencies. Check the entry point before editing. Hand off the commit, the user action you verified and any remaining gap so another thread can continue.
- Replace obsolete internal contracts, updating callers, tests, and docs together. Remove dead paths and fallbacks. Shipped engine migrations are append-only.
- Follow the [verification guide](docs/engineering/verify-agent-work.md) for setup, desktop QA, and PRs. Isolate your worktree, build, profile, and disposable workspace. Stop only processes you started. Never run fork PR code on maintainer hosts.
- Show a failing check before fixing a bug and a pass afterward. Test observable behavior. Wait for conditions instead of sleeping.
- Typecheck affected packages and run focused tests. Format JS and TS with `pnpm fmt`. Run `pnpm test:repo:source`, which includes lint and format checks.
- Use [rust-gate](.agents/skills/rust-gate/SKILL.md) for Rust checks. Never run bare Cargo.

## Read when relevant

- [Phone app](apps/mobile/AGENTS.md)
- [Product terms](CONTEXT.md)
- [How to test whether people build on shared apps](docs/engineering/shared-app-playtest.md)
- [Sign-in, sharing, sandboxing, and publishing](docs/engineering/security-boundaries.md)
