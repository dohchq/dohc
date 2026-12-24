import { fileURLToPath } from "node:url";
import { runDevCommand } from "./devCommand";

// The installed package's entry. Its build puts the app runtime's files in runtime/ beside this one.
const runtime = (file: string) => fileURLToPath(new URL(`./runtime/${file}`, import.meta.url));
const stop = new AbortController();
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
  process.once(signal, () => stop.abort());

const code = await runDevCommand(process.argv.slice(2), {
  cwd: process.cwd(),
  print: (line) => process.stdout.write(`${line}\n`),
  printError: (line) => process.stderr.write(`${line}\n`),
  runtime: { child: runtime("child.mjs"), persistentChild: runtime("persistent-child.mjs") },
  signal: stop.signal,
});
// Lets the last lines reach a pipe before the process ends.
process.stdout.write("", () => process.exit(code));
