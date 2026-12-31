# dohc-dev

Runs a [dohc](https://github.com/dohchq/dohc) app from a terminal, without the dohc desktop app or an account.
It builds the app, sets up its Data Collections, and serves it at a link on this computer.
When you run one app, saving a file rebuilds it and reloads the open page.

## Install

It needs Node.js 24.16 or newer.
Each [dohc release](https://github.com/dohchq/dohc/releases) after 0.4.0 has it as `dohc-dev.tgz`.
Copy that file's link, which holds the release's tag, and install it:

```sh
npm install --global --allow-remote=root https://github.com/dohchq/dohc/releases/download/<tag>/dohc-dev.tgz
```

npm 12 installs from a link only with `--allow-remote=root`. npm 11 may warn that it doesn't know the setting, and installs it anyway.
To update, run the same command with a newer release's link. To remove it, run `npm uninstall --global dohc-dev`.

To give everyone on a project the same version, add the line `allow-remote=root` to the project's `.npmrc`. Then install it there:

```sh
npm install --save-dev https://github.com/dohchq/dohc/releases/download/<tag>/dohc-dev.tgz
```

Commit `.npmrc`, `package.json` and `package-lock.json`. Everyone else runs `npm ci`, then `npx --no -- dohc-dev my-app`.
Keep the `--no`. dohc doesn't publish dohc-dev on npm, and without it npx can fetch and run someone else's package of that name.

## Start a new app

```sh
dohc-dev my-app --new
```

This writes a small task list into `my-app` and runs it: a page, a table, the operations dohc writes from `dataset.json`, and one operation of its own. `my-app` must be new or empty, apart from `.git`.
Change any of it. To check it from a script or an agent, add `--check`:

```sh
dohc-dev my-app --check --call 'addTask={"values":{"Title":"Tea"}}' --call listTasks
```

## Run an app

```sh
dohc-dev my-app                       # run it
dohc-dev my-app --call listItems      # run it, and run an operation after the first build
dohc-dev my-app --check --call 'addItem={"name":"Tea"}'   # build once, run the operation, exit 0 or 1
dohc-dev --help
```

`my-app` holds an `app.publish.json`. Paths in it start at the workspace folder.
dohc-dev looks for the dohc workspace around `my-app`. Without one, it uses the folder that holds `my-app`. Use `--root` to choose another.

Add `--json` to get one JSON object per line: `created`, `ready` (with the link and the operations), `rebuilt`, `unchanged`, `failed`, `call`, `refused`, `crashed`, `warning` and `checked`.

## Try two apps on the same records

Use `--with` to run a second app in the same temporary store. For example, from the root of the dohc source checkout:

```sh
dohc-dev examples/when-we-can/host --with examples/when-we-can/guest --root examples
```

Open both links on this computer. In **When we can**, choose **Open invitation**. In **Count me in**, offer to bring a projector as Jo. Check that Jo appears in the host's plan. Change the offer on Jo’s ticket and watch the plan change. Use **Refresh** if needed.

Press Ctrl+C to discard the run. Run the same command again and open the new links to start over. A pair stays on the builds you started until you restart it, even when you save files.

For a pair, the terminal names the app that stopped or whose operation failed. In JSON, `crashed` and `refused` include its `appRoot`.

To start from a private copy made with `dohc copy create`, run this inside the copy, with both app folders under `when-we-can`:

```sh
dohc-dev when-we-can/host --with when-we-can/guest
```

The terminal lists which records came from the copy. Add `--empty` for a fresh start. Neither app writes changes back to the copy.

- Both app folders are relative to your current directory. The two manifests must use the same root and share at least one Data Collection at the same path and revision.
- Run only apps you trust. Naming both approves each one separately for this run. Each gets its own local link and only its own operations. Both pages stay offline. A guest app runs as a local app, without creating a share or a guest identity.
- `--port`, `--call` and `--migration` apply to the first app. The second gets a free port and sees any changes to their common records. Use `--check` to build and load both pages once. With `--json`, `ready` includes the first app's `appRoot` and a `companion` with its own `appRoot`, `url` and `operations`. A successful `checked` includes the companion without its URL.

## Types in your editor

A new app's `tsconfig.json` extends `./.dohc/types/tsconfig.json`. dohc-dev writes that file each time it starts, so your editor and `tsc` know React, the `dohc/*` modules, and the `ctx` each operation gets. With TypeScript 5.9 or newer installed, `tsc -p my-app` checks them. dohc-dev itself doesn't.

Each build that works also writes what your Collections' operations take and return, so the hooks from `dohc/app` know them. A wrong operation or field name is then a type error, and `data` has your fields. See [Typed rows and operations](https://github.com/dohchq/dohc/blob/main/docs/reference/app-kit.md#typed-rows-and-operations). These types stay as the last build left them, so after you change `dataset.json`, build before you run `tsc`.

For an app you already have, add a `tsconfig.json` with this line and start dohc-dev once:

```json
{ "extends": "./.dohc/types/tsconfig.json" }
```

`.dohc/types` holds its own `.gitignore`, because its paths point to the dohc-dev on your computer. Everyone else gets theirs the first time they run the app.

## Run it on real records

Each run starts with empty Collections. In a private copy that `dohc copy create` made, it starts with the copy's records instead.
dohc-dev reads them there and changes only its own temporary records, so you can run it as often as you like.
Pass `--empty` to start without them.

Changing a Collection's tables then needs SQL that fits the old records to the new tables, as it does in dohc. Put it in a file and pass it:

```sh
dohc-dev my-app --migration my-app/orders/dataset.json=my-app/orders/add-note.sql --call listOrders
```

Each time you save the tables or that file, the records start over from the copy, the SQL runs, and so does each `--call`.
Keep the file. dohc needs it when you approve the change in your workspace.

## What to expect

- Records are temporary. dohc-dev removes them when it stops, or on its next run if it was killed. In a single running app, a change to a Collection's tables starts them over, then runs each `--call` again.
- dohc-dev only reads your files. It writes in your app's folder for `--new`, and `.dohc/types` when your `tsconfig.json` asks for it.
- The page can't reach the internet unless you pass `--allow-network`. This works only with a single app. In a private copy with records, it also needs `--empty`. The same operations run as in dohc.
- `--call` also runs an action with `needsApproval`, as if you had said yes in dohc. The page can't run it, as in dohc.
- `--check` builds the app, loads its page and runs its operations. It does not run the page's own code.
- An app that names its Collection's `revision` in `app.publish.json` is held to it. Remove `revision` and `revisionSha256` there to change the Collection's files.
- Apps with Document Collections or calls to outside services need dohc, and dohc-dev refuses them. Sign-in, messages to your agent and the work summary are off.
- Only this computer can open the link. Over SSH, forward the port: `ssh -L 4400:127.0.0.1:4400 host`.
- Run it on apps you trust to build on your computer. It compiles them without the desktop app's process limits.

AGPL-3.0-only. The release it came from has its source. `licenses/` holds the licenses of the software inside.
