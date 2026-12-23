# Workspace file versions

When you edit a workspace file by hand, use the version syntax below. The version tells dohc how to read the file and which [features an app can use](#app-level).

| File | Version syntax | Purpose |
| --- | --- | --- |
| `canvas.dohc.json` | `"version": 1` | Canvas name, Room ID, widget positions and list views |
| `app.publish.json` | `"version": 5` | App source inputs and data bindings. The version is the app level, below |
| `collection.yaml` | `version: 1` | Collection fields and views |
| `dohc.json` | `"version": 1` | App metadata (`title`, `icon`, `summary`), preview, and build settings |
| `.dohc/files.toml` | `version = 1` | File tracking and search rules |

Put the version at the root of each document, before any TOML table headers.
A canvas requires a version. For the other files above, dohc assumes version 1 if you omit it.
Generated app and Collection (list) files include the version. You write `files.toml` by hand.

dohc won't apply a file with an invalid or newer version. For a newer version, it names the file and asks you to update dohc.

In `dohc.json`, you can set these optional fields.

- `"type": "app"` declares an app folder. If you specify a different type, dohc needs another way to recognize the app, such as `index.html` or `app.publish.json`. A build output path alone isn't enough.
- `"title"` names the app in the Library and on its widget.
- `"icon"` takes a single emoji.
- `"summary"` takes up to 140 characters on one line.

## App level

In `app.publish.json`, `version` sets the minimum app level. Each level adds support for app kit exports and behavior, compiler features, manifest keys or Collection features.

This build runs levels 1 to 5.

- Level 3 adds Tailwind CSS in app stylesheets and puts every `dohc/ui` rule in its layer.
- Level 4 adds `useAppUser` and the `signIn` key so visitors can sign in through a share link.
- Level 5 adds `ctx.sha256` in Collection operations.

New apps use the latest level supported by the build that created them. When you change an app's code, set `version` to the current level of the build you test with. Never lower it.
If the version is missing, dohc assumes level 1 so older apps open as before.

If the app requires a higher level than your build supports, dohc refuses to open, approve, stage, verify or share it.
It names the app folder and says "needs a newer version of dohc. Update dohc to open it."
Builds from before app levels say the file "uses a newer version. Update dohc to read this file."
A copy already approved on a computer keeps running there until the app is reviewed again.

## Other rules

`app.publish.json` accepts only `version`, `entryPath`, `inputs`, `packageMap`, `collection`, `dataset`, `datasets`, `external`, `workSummary`, `agent`, and `signIn`.
It accepts at most one `collection`, `dataset`, or `datasets` binding. Retired `backend` declarations remain invalid.

Unknown Collection properties prevent schema rewrites. An unsupported Collection version blocks record binding and adoption. Record sync continues.
When an agent tries to read the Collection, dohc names `collection.yaml` and asks for an update. Relay refusals ask you to update the sync service.

If dohc can't read `.dohc/files.toml` or the file uses a newer version, dohc pauses and retries any capture that depends on its rules.
If `files.toml` is malformed, the engine keeps using its baseline capture rules.
All three failures stop file search.

In `dohc-settings.json` and `.dohc/local/settings.local.json`, an unknown key leaves the other settings in effect.
`dohc-settings.json` uses `"version": 2`. dohc reads a version 1 file's agent as the `default` entry under `agents` and writes version 2 on its next save.
`agents` stores each agent by ID. A mistake in one entry turns off only that agent.

One row in Notices names the file and ignored keys. Saving preserves those keys and their values.
After fixing the file, choose **Try again**. Closing the notification leaves the row in Notices.
