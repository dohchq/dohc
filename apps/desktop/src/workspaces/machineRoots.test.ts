import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, symlink } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createMachineRoots, foldWindowsPath } from "./machineRoots";
import { createTestScratch } from "./testTemp";

const children: ChildProcess[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    child.kill();
    await once(child, "exit");
  }
});

/** Another dohc profile: its own process, running this module, that holds what `body` takes. */
async function otherProfile(namespace: string, body: string, path = ""): Promise<ChildProcess> {
  const module = pathToFileURL(join(import.meta.dirname, "machineRoots.ts")).href;
  const child = spawn(
    process.execPath,
    [
      "--experimental-strip-types",
      "--no-warnings",
      "--input-type=module",
      "-e",
      `const { createMachineRoots } = await import(${JSON.stringify(module)});
       const roots = createMachineRoots({ namespace: process.argv[1] });
       const path = process.argv[2];
       const hold = () => { console.log("held"); return new Promise((done) => process.stdin.once("data", done)); };
       ${body}
       process.exit(0);`,
      namespace,
      path,
    ],
    { stdio: ["pipe", "pipe", "inherit"], env: { ...process.env, NODE_OPTIONS: "" } },
  );
  children.push(child);
  const [line] = await Promise.race([
    once(createInterface({ input: child.stdout! }), "line"),
    once(child, "exit").then(() => ["exited"]),
  ]);
  expect(line).toBe("held");
  return child;
}

async function release(child: ChildProcess): Promise<void> {
  child.stdin!.write("\n");
  await once(child, "exit");
}

const names = () => `dohc-test-${randomUUID()}`;

it("folds the spellings Windows treats as one path", () => {
  expect(foldWindowsPath("C:/Users/Ada/Notes. /")).toBe("c:\\users\\ada\\notes");
  expect(foldWindowsPath("C:\\")).toBe("c:");
  expect(foldWindowsPath("C:\\Users\\Ada\\x\\..\\Notes")).toBe("c:\\users\\ada\\notes");
});

it("takes no lock and reserves nothing off Windows", async () => {
  const roots = createMachineRoots({ platform: "linux", namespace: names() });
  const nested = roots.withLock(() => roots.withLock(async () => "ran"));
  await expect(nested).resolves.toBe("ran");
  await roots.withReservations(async (reserve) => {
    await reserve("/home/ada/Home");
    expect(await roots.anyReserved(["/home/ada/Home"])).toBe(false);
  });
});

describe.runIf(process.platform === "win32")("on Windows", () => {
  it("runs one holder at a time in a process, and frees the lock after a failure", async () => {
    const roots = createMachineRoots({ namespace: names() });
    let inside = 0;
    let most = 0;
    const work = async () => {
      most = Math.max(most, (inside += 1));
      await new Promise((resolve) => setImmediate(resolve));
      inside -= 1;
    };
    await expect(roots.withLock(() => Promise.reject(new Error("stopped")))).rejects.toThrow(
      "stopped",
    );
    await Promise.all(Array.from({ length: 5 }, () => roots.withLock(work)));
    expect(most).toBe(1);
  });

  it("waits for another profile, refuses when the wait runs out, and never runs the work", async () => {
    const namespace = names();
    const other = await otherProfile(namespace, "await roots.withLock(hold);");
    let ran = false;
    await expect(
      createMachineRoots({ namespace, waitMs: 100 }).withLock(async () => {
        ran = true;
      }),
    ).rejects.toMatchObject({ code: "busy" });
    expect(ran).toBe(false);

    const waiting = createMachineRoots({ namespace }).withLock(async () => "ran");
    await release(other);
    await expect(waiting).resolves.toBe("ran");
  });

  it("frees a crashed profile's lock and reservations", async () => {
    const namespace = names();
    const root = await createTestScratch("dohc-machine-roots-");
    const other = await otherProfile(
      namespace,
      "await roots.withReservations(async (reserve) => { await reserve(path); await roots.withLock(hold); });",
      join(root, "Home"),
    );
    const roots = createMachineRoots({ namespace });
    expect(await roots.anyReserved([join(root, "Home")])).toBe(true);
    other.kill("SIGKILL");
    await once(other, "exit");
    await expect(roots.withLock(async () => "ran")).resolves.toBe("ran");
    expect(await roots.anyReserved([join(root, "Home")])).toBe(false);
  });

  it("shows another profile's reservation for a folder that isn't made yet, under any spelling", async () => {
    const namespace = names();
    const root = await createTestScratch("dohc-machine-roots-");
    await mkdir(join(root, "Real"));
    await symlink(join(root, "Real"), join(root, "Link"), "junction");
    const home = join(root, "Real", "New", "Home");
    const other = await otherProfile(
      namespace,
      "await roots.withReservations(async (reserve) => { await reserve(path); await hold(); });",
      join(root, "Link", "New", "Home"),
    );
    const roots = createMachineRoots({ namespace });
    expect(await roots.anyReserved([join(home, "Drafts"), home.toUpperCase()])).toBe(true);
    expect(await roots.anyReserved([join(root, "Real", "New"), `${home} 2`])).toBe(false);
    await release(other);
    expect(await roots.anyReserved([home])).toBe(false);
  });

  it("lets two callers reserve one folder and keeps it reserved until both finish", async () => {
    const roots = createMachineRoots({ namespace: names() });
    const root = await createTestScratch("dohc-machine-roots-");
    const home = join(root, "Home");
    await roots.withReservations(async (first) => {
      await first(home);
      await expect(
        roots.withReservations(async (second) => {
          await second(home);
          throw new Error("join failed");
        }),
      ).rejects.toThrow("join failed");
      expect(await roots.anyReserved([home])).toBe(true);
    });
    expect(await roots.anyReserved([home])).toBe(false);
  });
});
