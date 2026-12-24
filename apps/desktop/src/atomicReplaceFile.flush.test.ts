import { readFileSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { atomicReplaceFile, atomicReplaceFileSync } from "./atomicReplaceFile";
import { createTestScratch } from "./workspaces/testTemp";

const disk = vi.hoisted(() => ({
  events: [] as string[],
  descriptors: new Map<number, string>(),
  fail: undefined as Error | undefined,
}));
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return {
    ...fs,
    open: async (...args: Parameters<typeof fs.open>) => {
      const handle = await fs.open(...args);
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        if (disk.fail) throw disk.fail;
        await sync();
        disk.events.push(`flush ${String(args[0])}`);
      };
      return handle;
    },
    rename: async (...args: Parameters<typeof fs.rename>) => {
      await fs.rename(...args);
      disk.events.push(`rename ${String(args[0])}`);
    },
  };
});
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    openSync: (...args: Parameters<typeof fs.openSync>) => {
      const descriptor = fs.openSync(...args);
      disk.descriptors.set(descriptor, String(args[0]));
      return descriptor;
    },
    fsyncSync: (descriptor: number) => {
      if (disk.fail) throw disk.fail;
      fs.fsyncSync(descriptor);
      disk.events.push(`flush ${disk.descriptors.get(descriptor)}`);
    },
    renameSync: (...args: Parameters<typeof fs.renameSync>) => {
      fs.renameSync(...args);
      disk.events.push(`rename ${String(args[0])}`);
    },
  };
});

let destination: string;
beforeEach(async () => {
  destination = join(await createTestScratch("dohc-atomic-flush-"), "state.json");
  disk.events = [];
  disk.fail = undefined;
});

const variants = [
  {
    name: "asynchronous",
    replace: (options?: { flush?: boolean }) =>
      atomicReplaceFile(destination, (temporary) => writeFile(temporary, "next"), options),
  },
  {
    name: "synchronous",
    replace: async (options?: { flush?: boolean }) =>
      atomicReplaceFileSync(destination, (temporary) => writeFileSync(temporary, "next"), options),
  },
];

// A new state file written with a plain write is flushed without asking for it.
it.each(variants)("flushes a plain $name write before its rename", async ({ replace }) => {
  await replace();
  expect(disk.events).toHaveLength(2);
  const [flush, rename] = disk.events;
  expect(flush).toBe(rename!.replace("rename ", "flush "));
  expect(basename(flush!)).toMatch(/^state\.json\.tmp-/u);
  expect(readFileSync(destination, "utf8")).toBe("next");
});

it.each(variants)("keeps the old file when the $name flush fails", async ({ replace }) => {
  writeFileSync(destination, "previous");
  disk.fail = Object.assign(new Error("disk full"), { code: "ENOSPC" });
  await expect(replace()).rejects.toBe(disk.fail);
  expect(disk.events).toEqual([]);
  expect(readFileSync(destination, "utf8")).toBe("previous");
});

it.each(variants)("leaves the $name flush to a writer that asks", async ({ replace }) => {
  await replace({ flush: false });
  expect(disk.events).toHaveLength(1);
  expect(disk.events[0]).toMatch(/^rename /u);
});
