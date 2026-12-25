import { createRequire } from "node:module";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { runDevCommand } from "./devCommand";

// The installed package's entry. Its build puts the app runtime's files in runtime/ beside this one.
const runtime = (file: string) => fileURLToPath(new URL(`./runtime/${file}`, import.meta.url));
// Beside it too, in types/. npm installs React's.
const installed = (name: string) =>
  dirname(createRequire(import.meta.url).resolve(`${name}/package.json`));
const stop = new AbortController();
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
  process.once(signal, () => stop.abort());
// Whoever read the lines is gone, as after `dohc-dev | head -1`.
for (const stream of [process.stdout, process.stderr]) stream.on("error", () => stop.abort());

// Node ends by itself once the lines are out. Ending it sooner can crash it on Windows while a connection closes.
process.exitCode = await runDevCommand(process.argv.slice(2), {
  cwd: process.cwd(),
  print: (line) => process.stdout.write(`${line}\n`),
  printError: (line) => process.stderr.write(`${line}\n`),
  runtime: { child: runtime("child.mjs"), persistentChild: runtime("persistent-child.mjs") },
  types: {
    dohc: fileURLToPath(new URL("./types", import.meta.url)),
    react: installed("@types/react"),
    "react-dom": installed("@types/react-dom"),
  },
  signal: stop.signal,
});
