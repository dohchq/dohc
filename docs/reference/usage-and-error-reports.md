# Usage and error reports

Official dohc releases send usage and error reports to dohc's developers.
Both are on by default. You can turn each off separately on a canvas under
**dohc → Settings → Privacy**.

Before a release can send its first report, dohc shows a notice naming the
kinds of reports it sends. The notice stays until you close it.

- dohc never sends a kind of report the notice hasn't named. If you enable
  the other kind later, dohc names it in a new notice before sending it.
- If both switches are off, no notice appears until you turn one on.
- dohc shows the notice again if a release expands what usage reports count.

## Usage reports

Usage reports count completed actions and reliability signals. They go to PostHog
directly or through `https://dohc.computer/telemetry`. If a send fails, dohc
waits longer between retries for up to 30 minutes. It drops permanent failures
immediately. Turning off **Send usage reports** stops any send in progress
and clears the queue at once.

| Event | Sent when |
| --- | --- |
| `app_launched` | dohc starts. Carries bucketed workspace counts (`0`, `1`, `2-5`, `6+`), bucketed synced workspace counts, and whether agents are configured. |
| `app_active_heartbeat` | At most once per UTC day while dohc is running, on window focus or a tracked action. |
| `app_update_event` | An update becomes available, starts downloading, finishes downloading, starts installing, or fails (with the failing step). |
| `workspace_added` | You create a local workspace, open an existing folder, join a synced workspace, open a shared view, or mount a share. |
| `workspace_opened` | A window opens a workspace. Carries how it opened (`user`, `auto_restore`, or `deep_link`) and the workspace kind (`local`, `synced`, or `received_share`). |
| `feature_used` | A core desktop action or automation succeeds. Carries its fixed capability ID and door (`renderer` or `automation`). |
| `tool_invoked` | A local CLI or MCP write tool completes, or any CLI or MCP call fails or is refused. Carries the door (`cli` or `mcp`), capability ID, outcome (`ok`, `error`, or `refused`), and duration in ms. Successful read calls are skipped. |
| `share_created` | You share with people, or create a share link. The event says which. |
| `app_published` | You publish an app. The event says whether it runs locally. |
| `chat_message_sent` | You send a chat message. |
| `crash_signal` | A window, GPU, utility, engine, or prior fatal main process crash occurs. Carries only the source and fixed reason, with its timestamp rounded down to the UTC hour; error reports carry no installation ID. |

Each usage event also carries a random ID made for this installation, a per-event
UUID, `schema_version: 2`, the dohc version, release channel, package target
(`dist`), operating system name and version, processor type, and `server_kind`
(`none`, `drive`, or `self_hosted`). dohc asks PostHog not to build a person
profile and not to look up a location from the connection.

## Error reports

Error reports also go to PostHog. Each report includes the following details.

- The error type, if dohc recognizes it.
- The message, if dohc wrote it from a fixed template. All other messages
  read `<message withheld>`.
- Where the error happened in dohc's own code.
- Which part failed (the app, a window, the graphics process or the workspace engine).
- The dohc version, release channel, operating system, processor type and Electron version.

Each error report gets a new random ID. It never includes the installation ID
or any ID that links it to other error or usage reports. dohc asks PostHog
not to build a person profile or look up a location from the connection.
Per launch, dohc sends each distinct problem once, up to 25 problems in all.

## What reports never hold

Neither kind of report includes file, folder or workspace names, file content, chats,
prompts, links, account details, or paths outside dohc's own code. dohc
does not record your screen, your clicks, or its logs, and it sends no crash
dumps.

The crash report and diagnostics stay on this computer. A crash report leaves
only when you choose **Send report** and confirm in dohc's dialog.
**Settings → Privacy → Diagnostics** shows the same facts about this computer,
and you can copy them or save them to a file.

## Turn reports off

- Turn off either switch in **dohc → Settings → Privacy**. dohc stops any send
  in progress for that kind of report and clears its queue.
- Or set `"privacy": { "usageReports": false, "errorReports": false }` in
  `dohc-settings.json`.
- Or start dohc with `DOHC_TELEMETRY=off` or `DO_NOT_TRACK=1` in its
  environment.

Development builds, test runs and builds without a PostHog project send no reports.
