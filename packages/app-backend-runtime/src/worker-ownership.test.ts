import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { chmod, link, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  acquireSupervisorOwnership,
  acquireWorkerLease,
  type SupervisorOwnership,
} from "./worker-ownership.ts";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "dohc-worker-ownership-"));
  cleanups.push(() => rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 }));
  return root;
}
function owned(owner: SupervisorOwnership) {
  cleanups.push(async () => owner.close());
  return owner;
}
async function child(code: string): Promise<{ child: ChildProcess; message: any }> {
  const processChild = spawn(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", "--input-type=module", "--eval", code],
    { stdio: ["ignore", "pipe", "pipe", "ipc"], serialization: "advanced", windowsHide: true },
  );
  let stderr = "";
  processChild.stderr?.on("data", (chunk) => {
    stderr += chunk;
  });
  const exited = once(processChild, "exit");
  cleanups.push(async () => {
    if (processChild.exitCode === null && processChild.signalCode === null) {
      processChild.kill("SIGKILL");
      await exited;
    }
  });
  const message = await Promise.race([
    once(processChild, "message").then(([message]) => message),
    exited.then(() => {
      throw Error(`Ownership child stopped: ${stderr}`);
    }),
  ]);
  return { child: processChild, message };
}
const moduleUrl = new URL("./worker-ownership.ts", import.meta.url).href;
it("prevents two supervisors from owning the same canonical root", async () => {
  const root = await fixture(),
    owner = owned(await acquireSupervisorOwnership(root));
  await expect(acquireSupervisorOwnership(root)).rejects.toThrow(
    "Another copy of dohc is using this Collection folder",
  );
  owner.close();
  owned(await acquireSupervisorOwnership(root));
});
it("recovers and removes a dead host's validated worker directory after a real process kill", async () => {
  const root = await fixture();
  const run =
    await child(`import {acquireSupervisorOwnership} from ${JSON.stringify(moduleUrl)};import {writeFile} from 'node:fs/promises';import {join} from 'node:path';
    const owner=await acquireSupervisorOwnership(${JSON.stringify(root)});const path=await owner.createDirectory();await writeFile(join(path,'app.sqlite'),'private data');process.send({path});process.on('message',()=>{});`);
  const exit = once(run.child, "exit");
  run.child.kill("SIGKILL");
  await exit;
  owned(await acquireSupervisorOwnership(root));
  expect((await readdir(root)).filter((name) => name.startsWith("worker-"))).toEqual([]);
});
it("refuses startup while an orphan worker still owns its local lock", async () => {
  const root = await fixture(),
    owner = owned(await acquireSupervisorOwnership(root)),
    path = await owner.createDirectory();
  await writeFile(join(path, "app.sqlite"), "must survive");
  const run = await child(
    `import {acquireWorkerLease} from ${JSON.stringify(moduleUrl)};const lease=acquireWorkerLease(${JSON.stringify(path)},${JSON.stringify({ root: owner.root, session: owner.session })});process.send('locked');process.on('message',()=>lease.close());`,
  );
  owner.close();
  await expect(acquireSupervisorOwnership(root).then(owned)).rejects.toThrow(
    "Another copy of dohc is using this Collection folder",
  );
  expect(await readFile(join(path, "app.sqlite"), "utf8")).toBe("must survive");
  const exit = once(run.child, "exit");
  run.child.kill("SIGKILL");
  await exit;
  owned(await acquireSupervisorOwnership(root));
  expect((await readdir(root)).filter((name) => name.startsWith("worker-"))).toEqual([]);
});
it("rejects a delayed child from an expired host session before it can use data", async () => {
  const root = await fixture(),
    old = owned(await acquireSupervisorOwnership(root)),
    oldPath = await old.createDirectory(),
    stale = { root: old.root, session: old.session };
  old.close();
  const next = owned(await acquireSupervisorOwnership(root)),
    path = await next.createDirectory();
  expect(() => acquireWorkerLease(path, stale)).toThrow("earlier dohc session");
  expect(() => acquireWorkerLease(oldPath, stale)).toThrow();
  const lease = acquireWorkerLease(path, next);
  lease.close();
  await next.removeDirectory(path);
});
it("never deletes a directory whose ownership manifest is unknown", async () => {
  const root = await fixture(),
    owner = owned(await acquireSupervisorOwnership(root)),
    path = await owner.createDirectory();
  await writeFile(join(path, "app.sqlite"), "keep");
  owner.close();
  await writeFile(join(path, ".dohc-worker.json"), "{}");
  await expect(acquireSupervisorOwnership(root)).rejects.toThrow(
    "Check it before you remove anything",
  );
  expect(await readFile(join(path, "app.sqlite"), "utf8")).toBe("keep");
});
it("starts after a full disk left owner files with nothing in them, and removes only those", async () => {
  const root = await fixture(),
    id = "4e6ff8bb-8410-46d8-84f1-fc1736bccd4b",
    session = join(root, `.dohc-worker-session.json.${id}.tmp`),
    worker = join(root, `worker-${id}`),
    record = join(worker, `.dohc-worker.json.${id}.tmp`);
  await mkdir(worker);
  await mkdir(join(root, "worker-0b1c5a52-6f0e-4c39-9d55-2a4f7d1e8c60"));
  await writeFile(record, "", { mode: 0o600 });
  await writeFile(join(worker, "app.sqlite"), "keep");
  await expect(acquireSupervisorOwnership(root)).rejects.toThrow("missing or damaged");
  expect(await readFile(join(worker, "app.sqlite"), "utf8")).toBe("keep");
  await rm(join(worker, "app.sqlite"));
  await writeFile(session, "", { mode: 0o600 });
  owned(await acquireSupervisorOwnership(root));
  expect((await readdir(root)).sort()).toEqual([
    ".dohc-worker-lock.sqlite",
    ".dohc-worker-session.json",
  ]);
});
it.skipIf(process.platform === "win32")(
  "refuses a session record another user could change, and removes nothing",
  async () => {
    const root = await fixture(),
      owner = owned(await acquireSupervisorOwnership(root)),
      path = await owner.createDirectory();
    await writeFile(join(path, "app.sqlite"), "keep");
    owner.close();
    await chmod(join(root, ".dohc-worker-session.json"), 0o666);
    await expect(acquireSupervisorOwnership(root)).rejects.toThrow("not one only you can change");
    expect(await readFile(join(path, "app.sqlite"), "utf8")).toBe("keep");
  },
);
it("refuses a worker's owner record with a second name, and removes nothing", async () => {
  const root = await fixture(),
    owner = owned(await acquireSupervisorOwnership(root)),
    path = await owner.createDirectory();
  await writeFile(join(path, "app.sqlite"), "keep");
  owner.close();
  await link(join(path, ".dohc-worker.json"), join(root, "second-name.json"));
  await expect(acquireSupervisorOwnership(root)).rejects.toThrow("not one only you can change");
  expect(await readFile(join(path, "app.sqlite"), "utf8")).toBe("keep");
});
