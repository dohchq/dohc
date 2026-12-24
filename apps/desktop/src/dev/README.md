# dohc-dev

Runs a [dohc](https://github.com/dohchq/dohc) app from a terminal, without the dohc desktop app or an account.
It builds the app, sets up its Data Collections, and serves it at a link on this computer.
When you save a file, it rebuilds the app and the open page reloads.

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

## Run an app

```sh
dohc-dev my-app                       # run it
dohc-dev my-app --call listItems      # run it, and run an operation after the first build
dohc-dev my-app --check --call 'addItem={"name":"Tea"}'   # build once, run the operation, exit 0 or 1
dohc-dev --help
```

`my-app` holds an `app.publish.json`. Paths in it start at the workspace folder.
dohc-dev takes that to be the folder that holds `my-app`. Use `--root` to choose one further up.

Add `--json` to get one JSON object per line: `ready` (with the link and the operations), `rebuilt`, `unchanged`, `failed`, `call`, `refused`, `crashed`, `warning` and `checked`.

## What to expect

- Records are temporary. Each run starts with empty Collections and removes them when it stops. If it is killed instead, a `dohc-dev-` folder stays in your temp folder until you or your computer clears it. A change to a Collection's tables also starts them empty, then runs each `--call` again. Your files are only read.
- The page can't reach the internet unless you pass `--allow-network`. The same operations run as in dohc.
- `--check` builds the app, loads its page and runs its operations. It does not run the page's own code.
- An app that names its Collection's `revision` in `app.publish.json` is held to it. Remove `revision` and `revisionSha256` there to change the Collection's files.
- Apps with Document Collections or calls to outside services need dohc, and dohc-dev refuses them. Sign-in, messages to your agent and the work summary are off.
- Only this computer can open the link. Over SSH, forward the port: `ssh -L 4400:127.0.0.1:4400 host`.
- Run it on apps you trust to build on your computer. It compiles them without the desktop app's process limits.

AGPL-3.0-only. The release it came from has its source. `licenses/` holds the licenses of the software inside.
