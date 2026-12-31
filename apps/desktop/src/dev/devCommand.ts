import { lstat, mkdir, readdir, realpath, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { isShareablePath } from "@dohc/security-contract/share-selector";
import { isAppSourcePath, nameByteLength } from "@dohc/workspace-contracts/names";
import { isInside } from "../security/pathContainment";
import { writeAppTypes, type KitTypes } from "./appTypes";
import {
  DEV_DEFAULT_PORT,
  removeLeftStores,
  runFixedBuild,
  watchApp,
  type DevCall,
  type DevEvent,
  type DevRecords,
} from "./devRunner";
import { newAppFiles } from "./newApp";
import type { AppCollection } from "./operationTypes";

export const DEV_HELP = `Usage: dohc-dev [app folder] [options]

Runs a dohc app without dohc. It builds the app, sets up its Data Collections,
and opens it at a link on this computer. When you run one app, saving a file
rebuilds the app and reloads the open page.

The app folder needs an app.publish.json. Without a folder, dohc-dev uses this one.

  --new                  First write a small working app into the folder, which
                         must be new or empty.
  --root <folder>        The workspace folder that paths in app.publish.json start
                         at. Default: the workspace around the app folder, or
                         the folder that holds it.
  --with <app folder>    Run two existing apps on the same temporary records.
                         Both must use a common Collection under the same root.
                         Separate local links, no internet. Restart to rebuild
                         both and reset the records. --port, --call and --migration
                         apply to the first app.
  --call <name[=json]>   Run an operation after the first build, for example
                         --call 'addItem={"name":"Tea"}'. Repeat it to run more, in
                         order. With several Collections, use alias.name.
  --check                Build once, load each page, run each --call, then exit.
                         Exits 1 if anything failed. It does not run the page's code.
  --migration <Collection=file.sql>
                         The SQL that changes a private copy's records to fit new
                         tables. Name the Collection by its dataset.json or alias.
                         Both paths start at --root. Repeat it for more.
  --empty                Start every Collection empty, also in a private copy.
  --port <number>        From 1024. Default: ${DEV_DEFAULT_PORT}, or a free port if that is in use.
  --allow-network        Let the page reach the internet, as an approved app can.
  --json                 Print one JSON object per line.
  --help                 Show this help.

Records are temporary. Each run starts with empty Collections. In a private copy
that dohc copy create made, it starts with the copy's records, and never changes
them there. With one app, changing a Collection's tables or migration starts
the records over and runs each --call again.
`;

export class DevUsageError extends Error {}

export function parseDevArgs(argv: readonly string[]) {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        root: { type: "string" },
        with: { type: "string", multiple: true },
        call: { type: "string", multiple: true },
        check: { type: "boolean" },
        new: { type: "boolean" },
        port: { type: "string" },
        "allow-network": { type: "boolean" },
        migration: { type: "string", multiple: true },
        empty: { type: "boolean" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (error) {
    // Node goes on about how to pass a folder whose name starts with a dash.
    throw new DevUsageError((error as Error).message.split(". ")[0]!.replace(/\.?$/, "."));
  }
  const { values, positionals } = parsed;
  if (values.with && (values.with.length !== 1 || !values.with[0]))
    throw new DevUsageError("--with needs one companion app folder.");
  if (values.with && values.new)
    throw new DevUsageError("--with runs two existing apps. Create the new app first.");
  if (values.with && values["allow-network"])
    throw new DevUsageError("--with keeps both apps offline. Leave out --allow-network.");
  if (positionals.length > 1)
    throw new DevUsageError(`Choose one app folder, not ${positionals.length}.`);
  if (values.new && !positionals.length)
    throw new DevUsageError("--new needs the new app's folder, for example dohc-dev my-app --new.");
  const port = values.port === undefined ? undefined : Number(values.port);
  if (port !== undefined && !(Number.isInteger(port) && port >= 1024 && port <= 65_535))
    throw new DevUsageError(`--port needs a number from 1024 to 65535, not "${values.port}".`);
  if (values.check && port !== undefined)
    throw new DevUsageError("--check opens no link, so it takes no --port.");
  const calls = (values.call ?? []).map((text): DevCall => {
    const equals = text.indexOf("=");
    const name = equals < 0 ? text : text.slice(0, equals);
    if (!name)
      throw new DevUsageError(`--call needs an operation's name, for example --call listItems.`);
    if (equals < 0) return { name, input: {} };
    try {
      return { name, input: JSON.parse(text.slice(equals + 1)) };
    } catch (error) {
      throw new DevUsageError(
        `--call ${name} has input that is not JSON: ${(error as Error).message}`,
      );
    }
  });
  const migrations = (values.migration ?? []).map((text) => {
    const equals = text.lastIndexOf("="),
      sides = [text.slice(0, equals), text.slice(equals + 1)] as const;
    if (equals < 0 || !sides.every(Boolean))
      throw new DevUsageError(
        `--migration needs a Collection and a file, for example --migration my-app/dataset.json=my-app/add-notes.sql.`,
      );
    return sides.map((side) => side.replaceAll("\\", "/")) as [string, string];
  });
  if (values.empty && migrations.length)
    throw new DevUsageError("--empty leaves no records to change, so it takes no --migration.");
  return {
    folder: positionals[0] ?? ".",
    companion: values.with?.[0],
    root: values.root,
    port,
    calls,
    check: values.check === true,
    create: values.new === true,
    allowNetwork: values["allow-network"] === true,
    migrations: Object.fromEntries(migrations),
    empty: values.empty === true,
    json: values.json === true,
    help: values.help === true,
  };
}

// An app's own words can hold terminal control codes.
const plain = (text: string) => text.replace(/[^\P{Cc}\n\t]/gu, "");
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
const listed = (names: readonly string[]) => (names.length ? names.join(", ") : "none");
const from = (records: readonly DevRecords[]) =>
  records
    .map(({ collection, savedAtMs }) => `${collection} as of ${new Date(savedAtMs).toISOString()}`)
    .join(", ");

export function describeDevEvent(event: DevEvent): string {
  switch (event.event) {
    case "created":
      return plain(`Wrote a new app to ${event.folder}. Start with src/App.tsx.`);
    case "ready":
      if (event.companion) {
        const { companion } = event;
        return plain(
          [
            `Built both apps in ${seconds(event.ms)}.`,
            ...(event.records.length ? [`Using a private copy of ${from(event.records)}.`] : []),
            `\n  ${event.appRoot} · ${listed(event.operations)}\n  ${event.url}`,
            `\n  ${companion.appRoot} · ${listed(companion.operations)}\n  ${companion.url}`,
            "\nPress Ctrl+C to discard the temporary records. Run again to rebuild both and start over.",
          ].join("\n"),
        );
      }
      return plain(
        `Built in ${seconds(event.ms)}. Operations: ${listed(event.operations)}.${event.records.length ? `\nRecords from this private copy: ${from(event.records)}.` : ""}\n\n  ${event.url}\n\nSave a file to rebuild. Press Ctrl+C to stop.`,
      );
    case "rebuilt":
      return plain(
        `Rebuilt in ${seconds(event.ms)}.${
          event.restarted
            ? ` The tables or a migration changed, so the records started over${event.restarted.records.length ? ` from this private copy: ${from(event.restarted.records)}` : ", empty"}.`
            : ""
        }`,
      );
    case "unchanged":
      return "Saved. Nothing in the app changed.";
    case "failed":
      return plain(
        event.running
          ? `Not rebuilt: ${event.message}\nThe last build is still running.`
          : `Not built: ${event.message}`,
      );
    case "call":
      return plain(
        event.ok
          ? `${event.operation}: ${JSON.stringify(event.result)}`
          : `${event.operation} failed: ${event.message}`,
      );
    case "refused":
      return plain(
        `${event.appRoot ?? "The page"} called ${event.operation}, which failed: ${event.message}`,
      );
    case "crashed":
      return plain(`${event.appRoot ?? "The page"} stopped working: ${event.message}`);
    case "warning":
      return plain(`Warning: ${event.message}`);
    case "checked": {
      if (!event.ok) return `Check failed after ${seconds(event.ms)}.`;
      const result = event.companion
        ? `Both apps built and their pages loaded in ${seconds(event.ms)}. Neither page's code was run.`
        : `Checked in ${seconds(event.ms)}: the app builds and its page loads. The page's code was not run.`;
      return plain(
        result +
          (event.records.length ? ` Records from this private copy: ${from(event.records)}.` : ""),
      );
    }
  }
}

/** The workspace whose files hold this folder, or null. */
async function workspaceAround(folder: string): Promise<string | null> {
  for (let at = folder; ; at = dirname(at)) {
    const manifest = await stat(join(at, ".dohc", "manifest.json")).catch(() => null);
    if (manifest?.isFile()) return at;
    if (dirname(at) === at) return null;
  }
}

/** The app's folder, its workspace, and the folder its paths start at: that workspace or the one above the app, unless --root names another. */
async function devFolders(cwd: string, args: { folder: string; root?: string; create: boolean }) {
  const real = async (name: string) => {
    const path = resolve(cwd, name);
    if (!(await stat(path).catch(() => null))?.isDirectory())
      throw new DevUsageError(`There is no folder at ${name}.`);
    return realpath(path);
  };
  const folder = args.create ? await newFolder(cwd, args.folder) : await real(args.folder);
  const above = dirname(folder);
  const workspace = await workspaceAround(above);
  const usual = workspace ?? above;
  const root = args.root === undefined ? usual : await real(args.root);
  if (folder === root)
    throw new DevUsageError(`The app folder must be a folder inside ${root}, not ${root} itself.`);
  if (!isInside(root, folder))
    throw new DevUsageError(
      `${folder} is not inside ${root}. Choose a --root that holds the app folder.`,
    );
  return { folder, root, workspace, needsRoot: root !== usual };
}

const ifMissing =
  <T>(value: T) =>
  (error: NodeJS.ErrnoException): T => {
    if (error.code === "ENOENT") return value;
    if (error.code === "ENAMETOOLONG")
      throw new DevUsageError(
        "The new app's path is too long. Use a shorter name or fewer folders.",
      );
    throw error;
  };

/** Where a new app goes: a folder that is empty, or not there yet. */
async function newFolder(cwd: string, name: string): Promise<string> {
  const path = resolve(cwd, name);
  const present = await lstat(path).catch(ifMissing(null));
  // `git init` may come first.
  if (present && !(present.isDirectory() && (await readdir(path)).every((e) => e === ".git")))
    throw new DevUsageError(`--new needs a new or empty folder, and ${name} is neither.`);
  return withoutLinks(path);
}

async function withoutLinks(path: string): Promise<string> {
  const real = await realpath(path).catch(ifMissing(null));
  if (real !== null || dirname(path) === path) return real ?? path;
  return join(await withoutLinks(dirname(path)), basename(path));
}

/** Writes a new app's files, once dohc could build them there. */
async function createApp(folder: string, root: string, needsRoot: boolean): Promise<void> {
  const appRoot = relative(root, folder).split(sep).join("/");
  const files = newAppFiles(appRoot, needsRoot);
  const paths = [appRoot, ...Object.keys(files).map((file) => `${appRoot}/${file}`)];
  // The folder's name is its Collection's too.
  if (
    !paths.every((path) => isShareablePath(path) && isAppSourcePath(path)) ||
    nameByteLength(basename(folder)) > 128
  )
    throw new DevUsageError(
      `dohc can't keep an app at ${appRoot}. Its name can have up to 128 bytes, with only letters, digits, spaces, - and _. Each file's path can have up to 1,024 bytes.`,
    );
  // The OS can reject the absolute path even when the relative path fits dohc.
  // Probe the longest one before creating any folders.
  const longest = paths.reduce((a, b) => (nameByteLength(a) > nameByteLength(b) ? a : b));
  await lstat(join(root, longest)).catch(ifMissing(null));
  for (const [path, content] of Object.entries(files)) {
    const file = join(folder, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content, { flag: "wx" });
  }
}

/** Runs the command and returns its exit code. */
export async function runDevCommand(
  argv: readonly string[],
  io: {
    cwd: string;
    print(line: string): void;
    printError(line: string): void;
    runtime?: { child: string; persistentChild: string };
    /** Where the installed package has the declarations an app's editor reads. */
    types?: KitTypes;
    signal: AbortSignal;
  },
): Promise<number> {
  const json = argv.includes("--json");
  const fail = (message: string) => {
    if (json) io.print(JSON.stringify({ event: "failed", message, running: false }));
    else io.printError(plain(message));
  };
  try {
    const args = parseDevArgs(argv);
    if (args.help) {
      io.print(DEV_HELP);
      return 0;
    }
    const report = (event: DevEvent) =>
      io.print(args.json ? JSON.stringify(event) : describeDevEvent(event));
    const { needsRoot, ...folders } = await devFolders(io.cwd, args);
    const { folder, root } = folders;
    let companion: string | undefined;
    if (args.companion) {
      const other = await devFolders(io.cwd, { folder: args.companion, root, create: false });
      if (other.folder === folder) throw new DevUsageError("--with needs a different app folder.");
      if (other.workspace !== folders.workspace)
        throw new DevUsageError("--with needs both app folders in the same workspace.");
      companion = other.folder;
    }
    if (args.create) {
      await createApp(folder, root, needsRoot);
      report({ event: "created", folder });
    }
    const { types } = io;
    const writeTypes =
      types &&
      ((folder: string, collections?: readonly AppCollection[]) =>
        writeAppTypes(folder, types, collections).catch((error: unknown) =>
          report({
            event: "warning",
            message: `Could not write the app's types: ${error instanceof Error ? error.message : String(error)}`,
          }),
        ));
    await writeTypes?.(folder);
    if (companion) await writeTypes?.(companion);
    const options = {
      ...folders,
      calls: args.calls,
      allowNetwork: args.allowNetwork,
      migrations: args.migrations,
      empty: args.empty,
      runtime: io.runtime,
      built: writeTypes,
      report,
      signal: io.signal,
    };
    await removeLeftStores();
    if (args.check || companion)
      return (await runFixedBuild({ ...options, companion, check: args.check, port: args.port }))
        ? 0
        : 1;
    await watchApp({ ...options, port: args.port });
    return 0;
  } catch (error) {
    // Stopping ends a run. It cuts a check short, and a check that did not finish did not pass.
    if (io.signal.aborted) return argv.includes("--check") ? 130 : 0;
    fail(error instanceof Error ? error.message : String(error));
    if (error instanceof DevUsageError && !json)
      io.printError("Run dohc-dev --help for the options.");
    return error instanceof DevUsageError ? 2 : 1;
  }
}
