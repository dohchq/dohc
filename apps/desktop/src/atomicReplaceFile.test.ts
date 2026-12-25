import { readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { atomicReplaceFile, atomicReplaceFileSync } from "./atomicReplaceFile";
import { createTestScratch } from "./workspaces/testTemp";

interface Dependencies {
  rename: (source: string, destination: string) => void;
  wait: (milliseconds: number) => void;
  platform: NodeJS.Platform;
}

type Replace = (
  destination: string,
  write: (temporary: string) => void,
  dependencies: Dependencies,
) => void | Promise<void>;

const variants: { name: string; replace: Replace }[] = [
  { name: "synchronous", replace: atomicReplaceFileSync },
  {
    name: "asynchronous",
    replace: (destination, write, dependencies) =>
      atomicReplaceFile(
        destination,
        async (temporary) => {
          write(temporary);
        },
        {
          platform: dependencies.platform,
          rename: async (source, target) => {
            dependencies.rename(source, target);
          },
          wait: async (milliseconds) => {
            dependencies.wait(milliseconds);
          },
        },
      ),
  },
];

describe.each(variants)("$name atomic replacement", ({ replace }) => {
  let directory: string;
  let destination: string;
  let write: ReturnType<typeof vi.fn<(temporary: string) => void>>;
  let dependencies: Dependencies;

  beforeEach(async () => {
    directory = await createTestScratch("dohc-atomic-replace-");
    destination = join(directory, "state.json");
    writeFileSync(destination, "previous");
    write = vi.fn((temporary: string) => {
      writeFileSync(temporary, "next");
    });
    dependencies = { rename: vi.fn(renameSync), wait: vi.fn(), platform: "win32" };
  });

  const run = async () => {
    await replace(destination, write, dependencies);
  };

  it("retries transient EPERM errors without rewriting the temp file", async () => {
    const error = Object.assign(new Error("destination locked"), { code: "EPERM" });
    const rename = vi.fn((source: string, target: string) => {
      expect(readFileSync(target, "utf8")).toBe("previous");
      expect(readFileSync(source, "utf8")).toBe("next");
      if (rename.mock.calls.length <= 3) throw error;
      renameSync(source, target);
    });
    dependencies.rename = rename;

    await run();

    expect(rename).toHaveBeenCalledTimes(4);
    expect(vi.mocked(dependencies.wait).mock.calls).toEqual([[8], [16], [32]]);
    expect(write).toHaveBeenCalledTimes(1);
    expect(readFileSync(destination, "utf8")).toBe("next");
    expect(readdirSync(directory)).toEqual(["state.json"]);
  });

  it("stops after six attempts, removes the temp file, and rethrows the final error", async () => {
    const errors = Array.from({ length: 6 }, (_, attempt) =>
      Object.assign(new Error(`locked on attempt ${attempt}`), { code: "EPERM" }),
    );
    const rename = vi.fn(() => {
      throw errors[rename.mock.calls.length - 1];
    });
    dependencies.rename = rename;

    await expect(run()).rejects.toBe(errors[5]);

    expect(rename).toHaveBeenCalledTimes(6);
    expect(vi.mocked(dependencies.wait).mock.calls).toEqual([[8], [16], [32], [64], [128]]);
    expect(write).toHaveBeenCalledTimes(1);
    expect(readFileSync(destination, "utf8")).toBe("previous");
    expect(readdirSync(directory)).toEqual(["state.json"]);
  });

  it("cleans a partial write without retrying or replacing the destination", async () => {
    const error = Object.assign(new Error("disk full"), { code: "ENOSPC" });
    write.mockImplementation((temporary) => {
      writeFileSync(temporary, "partial");
      throw error;
    });

    await expect(run()).rejects.toBe(error);

    expect(dependencies.rename).not.toHaveBeenCalled();
    expect(dependencies.wait).not.toHaveBeenCalled();
    expect(readFileSync(destination, "utf8")).toBe("previous");
    expect(readdirSync(directory)).toEqual(["state.json"]);
  });
});

describe("durable asynchronous replacement", () => {
  it.each(["linux", "win32"] as const)(
    "syncs the directory after rename on %s only",
    async (platform) => {
      const destination = join(await createTestScratch("durable-replace-"), "state.json");
      const events: string[] = [];
      await atomicReplaceFile(
        destination,
        async (temporary) => {
          writeFileSync(temporary, "next");
          events.push("write");
        },
        {
          platform,
          syncDirectory: true,
          rename: async () => {
            events.push("rename");
          },
          open: async (path, flags) => {
            expect(path).toBe(dirname(destination));
            expect(flags).toBe("r");
            events.push("open directory");
            return {
              sync: async () => {
                events.push("sync directory");
              },
              close: async () => {
                events.push("close directory");
              },
            };
          },
        },
      );
      expect(events).toEqual(
        platform === "win32"
          ? ["write", "rename"]
          : ["write", "rename", "open directory", "sync directory", "close directory"],
      );
    },
  );
});
