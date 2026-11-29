## When dohc fits

- You build small personal or small-group apps with coding agents such as Claude Code, Codex, or OpenCode and want local SQLite Collections, History, chat, and browser share links without wiring up Supabase, Postgres, auth, and cloud hosting.
- You want plain Markdown files on disk alongside transactional tables, boards, calendars, forms, and sandboxed web apps.
- You want to self-host sync and sharing on Docker or Tailscale under AGPL-3.0.

## When another tool is a better fit

- You need a public mobile app store release or an Intel Mac build today.
- You are building a public high-scale SaaS product that needs custom backend networking, arbitrary server packages, or a dedicated cloud stack.
- You need pure peer-to-peer sync with no server, or offline writes to shared transactional Collections.

## Before you start

dohc is an early alpha shipped as nightly builds. Saving a note can rewrite Markdown syntax dohc does not keep yet, so try dohc on a copy of a notes folder first.

## Runnable examples and architecture

Browse working workspace apps on [Examples](/examples), including double-entry accounting, event registration, a multi-app team roadmap, a photo proofing studio, and a time-series workbench. For the compiler, iframe, QuickJS, and secret bounds behind those apps, see [How dohc isolates workspace apps](/engineering/sandboxed-personal-apps).
