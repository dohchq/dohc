# Desktop capabilities

A canvas is where you arrange notes, lists and apps as widgets. You can work offline on Windows x64, Apple silicon Macs (macOS arm64) and Linux x64. There is no Intel Mac build.

To run apps, use Windows x64, macOS 13.5 or later on Apple silicon, or Linux x64 with kernel 5.13 or later and Landlock enabled.
Check your server's configuration before using sync, browser sharing, live editing or app publishing.

| Capability | Requirements |
| --- | --- |
| Local canvases, notes and lists | Desktop app. No account or server. |
| Sync between devices | Reachable self-hosted services, an account, and workspace authorization. |
| Sharing a canvas with named recipients | Reachable sharing services, recipient identity, and a share grant. |
| Browser access through a share link | Reachable share-web and relay services, with the owner's selected access. |
| Shared live document editing | A configured session host and the relay's required admission settings. |
| Publish an app from the packaged desktop | Windows x64, an Apple silicon Mac with macOS 13.5 or later, or Linux x64 with Linux 5.13 or later and Landlock enabled, and a server configured to accept app publishing. |
| Create a list (Collection) and its actions | Desktop app on Windows x64, an Apple silicon Mac, or Linux. No account or server. |
| Create and run a local Collection-backed app | Windows x64, an Apple silicon Mac with macOS 13.5 or later, or Linux x64 with Linux 5.13 or later and Landlock enabled, with the bundled app compiler and dataset runtime. No account or server. The approved app runs in a widget on your canvas. |
| Share an app with private data | App publishing plus backend-enabled relay services. The shared host must be reachable to confirm operations. |
| Manage app data through a list or an agent | An approved transactional Collection; table edits and app operations use the same dataset rules. |
| Run the bundled MCP launcher | The installed desktop app on Windows x64, an Apple silicon Mac, or Linux x64. dohc supplies Node.js. Linux arm64 builds need Node.js 22.13+, 23.4+, or 24+ on `PATH`. |
| Agent replies through MCP or `dohc chat reply` | An installed agent and the desktop app. dohc supplies the reply runtime on Windows x64, Apple silicon Macs, and Linux x64. Linux arm64 builds need Node.js 22.13+, 23.4+, or 24+ on `PATH`. |
| dohc Drive | [Service paused](https://dohc.computer/#drive). Local work and self-hosting are available. |

The supported self-host bundle provides the session host and live-editing limits.
You can edit existing Markdown documents live on the main version.
Moving, deleting or replacing a document pauses live editing for that document.
The server keeps the state it accepted and never silently applies it to another file.

- On macOS, move dohc to Applications before saving an MCP configuration.
- On Linux, dohc keeps the AppImage's MCP launcher and its Node.js at a stable path.
- If you move or rename an installed app, create its MCP configuration again.
- After dohc updates, restart your agent or reconnect its dohc server.

Every release target compiles Collection actions. Publishing an app or running
it locally requires the app compiler. It ships for Windows x64, Apple silicon
Macs with macOS 13.5 or later, and Linux x64 with kernel 5.13 or later and
Landlock enabled. Linux arm64 lacks the compiler's Node.js runtime.
You can read a shared app in a browser without the compiler.

Shared app data has one authoritative host. While it's offline, the desktop
cannot accept writes on its own. The [app backend guide](../how-to/app-backend.md)
covers local launch, sharing, owner management and recovery.

Recipients need network access to a private server. Public HTTPS hosting can
support browser links without a private network. Hosting grants no workspace
access. The server still enforces each share's permissions.
