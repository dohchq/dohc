import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
  chmod,
  link,
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  acquireSupervisorOwnership,
  acquireWorkerLease,
  type SupervisorOwnership,
} from "./worker-ownership.ts";

const LOCK = ".dohc-worker-lock.sqlite",
  RECORD = ".dohc-worker.json";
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
  // Holding the lock writes nothing, so it works on a full disk.
  expect((await readdir(path)).sort()).toEqual([LOCK, RECORD, "app.sqlite"]);
  expect((await stat(join(path, LOCK))).size).toBe(0);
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
it.each([RECORD, LOCK])(
  "refuses a worker's %s with a second name, and removes nothing",
  async (name) => {
    const root = await fixture(),
      owner = owned(await acquireSupervisorOwnership(root)),
      path = await owner.createDirectory();
    await writeFile(join(path, "app.sqlite"), "keep");
    owner.close();
    await link(join(path, name), join(root, "second-name"));
    await expect(acquireSupervisorOwnership(root)).rejects.toThrow("not one only you can change");
    expect(await readFile(join(path, "app.sqlite"), "utf8")).toBe("keep");
  },
);
it.skipIf(process.platform === "win32")(
  "makes a worker's lock and record files only this user can open",
  async () => {
    const owner = owned(await acquireSupervisorOwnership(await fixture())),
      path = await owner.createDirectory();
    for (const name of [LOCK, RECORD])
      expect((await stat(join(path, name))).mode & 0o777).toBe(0o600);
  },
);
// What a stopped process or a power cut can leave, and what it cannot. dohc removes a folder only
// when its record and lock show nobody uses it, or when it never got a record or any data.
it.each([
  { record: true, lock: "empty", data: true, removed: true },
  { record: true, lock: "empty", data: false, removed: true },
  { record: true, lock: "journal", data: true, removed: true },
  { record: true, lock: "journal", data: false, removed: true },
  { record: true, lock: "none", data: true, removed: false },
  { record: true, lock: "none", data: false, removed: true },
  { record: false, lock: "empty", data: true, removed: false },
  { record: false, lock: "empty", data: false, removed: true },
  { record: false, lock: "journal", data: true, removed: false },
  { record: false, lock: "journal", data: false, removed: false },
  { record: false, lock: "none", data: true, removed: false },
  { record: false, lock: "none", data: false, removed: true },
])(
  "starts over a leftover folder with record $record, lock $lock and data $data: removed $removed",
  async ({ record, lock, data, removed }) => {
    const root = await fixture(),
      owner = owned(await acquireSupervisorOwnership(root)),
      path = await owner.createDirectory();
    owner.close();
    if (!record) await rm(join(path, RECORD));
    if (lock === "none") await rm(join(path, LOCK));
    if (lock === "journal") await writeFile(join(path, `${LOCK}-journal`), Buffer.alloc(512));
    if (data) await writeFile(join(path, "app.sqlite"), "keep");
    const next = acquireSupervisorOwnership(root).then(owned);
    if (removed) await next;
    else await expect(next).rejects.toThrow();
    const left = (await readdir(root)).filter((name) => name.startsWith("worker-"));
    expect(left).toHaveLength(removed ? 0 : 1);
    if (data && !removed) expect(await readFile(join(path, "app.sqlite"), "utf8")).toBe("keep");
  },
);
it("starts after a creation stopped before its record was named", async () => {
  const root = await fixture(),
    owner = owned(await acquireSupervisorOwnership(root)),
    path = await owner.createDirectory();
  owner.close();
  await rename(
    join(path, RECORD),
    join(path, `${RECORD}.4e6ff8bb-8410-46d8-84f1-fc1736bccd4b.tmp`),
  );
  owned(await acquireSupervisorOwnership(root));
  expect((await readdir(root)).filter((name) => name.startsWith("worker-"))).toEqual([]);
});
