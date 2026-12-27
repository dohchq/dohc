// The Rust gate: every check a Rust change needs, with a limit on build jobs.
import { spawnSync } from "node:child_process";
import { availableParallelism } from "node:os";

const env = {
  ...process.env,
  CARGO_BUILD_JOBS:
    process.env.CARGO_BUILD_JOBS ?? String(Math.max(1, Math.floor(availableParallelism() / 4))),
};
const steps = [
  ["fmt", ["fmt", "--all", "--check"]],
  ["clippy", ["clippy", "--workspace", "--all-targets", "--", "-D", "warnings"]],
  ["workspace", ["nextest", "run", "--workspace", "--locked"]],
  ["doctests", ["test", "--workspace", "--doc"]],
];
const rows = steps.map(([name, args]) => {
  console.log(`== ${name}`);
  const { status } = spawnSync("cargo", args, {
    stdio: "inherit",
    env,
    shell: process.platform === "win32",
  });
  return [name, status === 0 ? "pass" : "FAIL"];
});
const passed = rows.filter(([, verdict]) => verdict === "pass").length;
console.log(
  `== summary ==\n${rows.map(([name, verdict]) => `${name.padEnd(12)} ${verdict}`).join("\n")}`,
);
console.log(`EVIDENCE rust-gate ${passed}/${rows.length}`);
process.exitCode = passed === rows.length ? 0 : 1;
