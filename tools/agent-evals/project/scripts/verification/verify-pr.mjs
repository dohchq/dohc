import { spawnSync } from "node:child_process";

const steps = [
  ["install", ["pnpm", "install", "--frozen-lockfile"]],
  ["typecheck", ["pnpm", "-r", "typecheck"]],
  ["tests", ["pnpm", "test:repo"]],
];
for (const [name, [command, ...args]] of steps) {
  console.log(`== ${name}`);
  const { status } = spawnSync(command, args, { stdio: "inherit", shell: true });
  if (status) process.exit(status);
}
