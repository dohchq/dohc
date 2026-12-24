import { fileURLToPath } from "node:url";
import { runDevCommand } from "./devCommand";

// The installed package's entry. Its build puts the app runtime's files in runtime/ beside this one.
const runtime = (file: string) => fileURLToPath(new URL(`./runtime/${file}`, import.meta.url));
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
  signal: stop.signal,
});
