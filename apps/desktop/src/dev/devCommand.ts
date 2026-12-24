import { realpath, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { isInside } from "../security/pathContainment";
import { checkApp, DEV_DEFAULT_PORT, watchApp, type DevCall, type DevEvent } from "./devRunner";

export const DEV_HELP = `Usage: dohc-dev [app folder] [options]

Runs a dohc app without dohc. It builds the app, sets up its Data Collections,
and opens it at a link on this computer. Saving a file rebuilds the app, and the
open page reloads.

The app folder needs an app.publish.json. Without a folder, dohc-dev uses this one.

  --root <folder>        The workspace folder that paths in app.publish.json start
                         at. Default: the folder that holds the app folder.
  --call <name[=json]>   Run an operation after the first build, for example
                         --call 'addItem={"name":"Tea"}'. Repeat it to run more, in
                         order. With several Collections, use alias.name.
  --check                Build once, load the page, run each --call, then exit.
                         Exits 1 if anything failed. It does not run the page's code.
  --port <number>        From 1024. Default: ${DEV_DEFAULT_PORT}, or a free port if that is in use.
  --allow-network        Let the page reach the internet, as an approved app can.
  --json                 Print one JSON object per line.
  --help                 Show this help.

Records are temporary. Each run starts with empty Collections, and so does a
change to a Collection's tables. dohc-dev then runs each --call again.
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
        call: { type: "string", multiple: true },
        check: { type: "boolean" },
        port: { type: "string" },
        "allow-network": { type: "boolean" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (error) {
    // Node goes on about how to pass a folder whose name starts with a dash.
    throw new DevUsageError((error as Error).message.split(". ")[0]!.replace(/\.?$/, "."));
  }
  const { values, positionals } = parsed;
  if (positionals.length > 1)
    throw new DevUsageError(`Choose one app folder, not ${positionals.length}.`);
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
  return {
    folder: positionals[0] ?? ".",
    root: values.root,
    port,
    calls,
    check: values.check === true,
    allowNetwork: values["allow-network"] === true,
    json: values.json === true,
    help: values.help === true,
  };
}

// An app's own words can hold terminal control codes.
const plain = (text: string) => text.replace(/[^\P{Cc}\n\t]/gu, "");
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
const listed = (names: readonly string[]) => (names.length ? names.join(", ") : "none");

export function describeDevEvent(event: DevEvent): string {
  switch (event.event) {
    case "ready":
      return `Built in ${seconds(event.ms)}. Operations: ${listed(event.operations)}.\n\n  ${event.url}\n\nSave a file to rebuild. Press Ctrl+C to stop.`;
    case "rebuilt":
      return event.emptied
        ? `Rebuilt in ${seconds(event.ms)}. The tables changed, so the Collections started empty.`
        : `Rebuilt in ${seconds(event.ms)}.`;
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
      return plain(`The page called ${event.operation}, which failed: ${event.message}`);
    case "crashed":
      return plain(`The page stopped working: ${event.message}`);
    case "warning":
      return plain(`Warning: ${event.message}`);
    case "checked":
      return event.ok
        ? `Checked in ${seconds(event.ms)}: the app builds and its page loads. The page's code was not run.`
        : `Check failed after ${seconds(event.ms)}.`;
  }
}

/** The app's folder and the folder its paths start at: the one above it, unless --root names another. */
async function devFolders(cwd: string, args: { folder: string; root?: string }) {
  const real = async (name: string) => {
    const path = resolve(cwd, name);
    if (!(await stat(path).catch(() => null))?.isDirectory())
      throw new DevUsageError(`There is no folder at ${name}.`);
    return realpath(path);
  };
  const folder = await real(args.folder);
  const root = args.root === undefined ? dirname(folder) : await real(args.root);
  if (folder === root)
    throw new DevUsageError(`The app folder must be a folder inside ${root}, not ${root} itself.`);
  if (!isInside(root, folder))
    throw new DevUsageError(
      `${folder} is not inside ${root}. Choose a --root that holds the app folder.`,
    );
  return { folder, root };
}

/** Runs the command and returns its exit code. */
export async function runDevCommand(
  argv: readonly string[],
  io: {
    cwd: string;
    print(line: string): void;
    printError(line: string): void;
    runtime?: { child: string; persistentChild: string };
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
    const options = {
      ...(await devFolders(io.cwd, args)),
      calls: args.calls,
      allowNetwork: args.allowNetwork,
      runtime: io.runtime,
      report: (event: DevEvent) =>
        io.print(args.json ? JSON.stringify(event) : describeDevEvent(event)),
      signal: io.signal,
    };
    if (args.check) return (await checkApp(options)) ? 0 : 1;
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
