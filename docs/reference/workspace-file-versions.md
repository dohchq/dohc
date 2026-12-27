# Workspace file versions

Check this table when editing a workspace file by hand. The version tells dohc how to read the file. For an app, it also sets the [features the app can use](#app-level).

| File | Version syntax | Purpose |
| --- | --- | --- |
| `app.publish.json` | `"version": 8` | App source inputs and data bindings. The version is the app level, below |
| `collection.yaml` | `version: 1` | Collection fields and views |
| `dohc.json` | `"version": 1` | App card metadata (`title`, `icon`, `summary`), preview, and build settings |
| `.dohc/files.toml` | `version = 1` | File tracking and search rules |

Put the version at the root of each document, before any TOML table headers.
dohc treats a missing version as 1. Generated app and Collection files include the version.
`files.toml` is hand-authored.
A newer version stops that file from applying and names the file with an instruction to update dohc.
An invalid version also stops the file from applying.

`dohc.json` uses `"type": "app"` to declare an app folder. The type is optional. Optional `"title"`, `"icon"` (a single emoji), and `"summary"` (up to 140 characters, single line) set how the app appears on App cards and tabs.
An explicit different type needs an independent app signal, such as `index.html` or `app.publish.json`, for detection.
A configured build output path alone is not an independent signal.

## App level

In `app.publish.json`, `version` is the oldest app level the app needs, like a plugin's minimum host version.
Each level adds what apps can use: app kit exports and behavior, compiler support, manifest keys, and Collection features.
This build runs levels 1 to 8. Level 3 adds Tailwind CSS in app stylesheets and puts every `dohc/ui` rule in its layer. Level 4 adds `useAppUser` and the `signIn` key, for a share-link visitor's sign-in. Level 5 adds `ctx.sha256` in Collection operations. Level 6 adds the `dohc/ui` and `dohc/app` [effects](app-kit.md#effects). Level 7 adds [`fieldNames`](app-kit.md#field-names-fieldnames) on a Collection binding. Level 8 adds [`checked` contracts](app-kit.md#typed-actions) on Collection actions. New apps start at the newest level of the dohc that made them.
Whoever changes an app's code sets `version` to the current level of the dohc they test it with, and never lowers it.
A missing version reads as 1, so apps written before levels existed open as they did.

A build older than the app's level refuses it on every surface that opens, approves, stages, verifies, or shares it.
It names the app folder and says "needs a newer version of dohc. Update dohc to open it."
Builds from before app levels say the file "uses a newer version. Update dohc to read this file."
A copy already approved on a computer keeps running there until the app is reviewed again.

## Other rules

`app.publish.json` accepts only `version`, `entryPath`, `inputs`, `packageMap`, `collection`, `dataset`, `datasets`, `external`, `workSummary`, `agent`, and `signIn`.
It accepts at most one `collection`, `dataset`, or `datasets` binding. Retired `backend` declarations remain invalid.
Unknown Collection properties still prevent schema rewrites. An unsupported Collection version prevents record binding and adoption.
Record sync continues. Agent reads name `collection.yaml` and ask for an update; relay refusals ask to update the sync service.
If dohc cannot read `.dohc/files.toml`, or the file uses a newer version, dohc pauses the capture that depends on its rules and retries it.
A malformed `files.toml` leaves the engine's baseline capture rules in effect.
Each of these policy failures stops file search.

On a disk that ignores capitals, a file rule applies to a new file under either spelling of its folder's name. Files History already has carry on.

In `dohc-settings.json` and `.dohc/local/settings.local.json`, an unknown key leaves the other settings in effect.
`dohc-settings.json` uses `"version": 2`. dohc reads a version 1 file's agent as the `default` entry under `agents` and writes version 2 on its next save.
`agents` keeps each agent by id, so a mistake in one entry turns off only that agent.
One Notices row names the file and ignored keys. Saves preserve those keys and their values.
Use **Try again** after fixing the file. Dismissing the toast keeps its Notices row.
