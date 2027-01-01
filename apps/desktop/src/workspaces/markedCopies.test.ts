import { execFile } from "node:child_process";
import { chmod, mkdir, readFile, readdir, stat, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { ipcWireError, readError, withErrorWords } from "../ipc/errorWords";
import { workspaceFileOperations } from "../ipc/workspaceFileOperations";
import {
  markAsDownloaded,
  markedCopyOf,
  removeEarlierMarkedCopies,
  removeMarkedCopies,
  systemMarkedCopies,
} from "./markedCopies";
import { withPrivacyDenial } from "./privacyDenial";
import { createTestScratch } from "./testTemp";

const linkType = process.platform === "win32" ? "junction" : "dir";
const unmarked = (profile: string) => ({
  ...systemMarkedCopies(profile),
  mark: async () => undefined,
});

function shown(error: unknown, platform: NodeJS.Platform) {
  const wire = String(ipcWireError(withPrivacyDenial(error, platform)));
  const received = new Error(
    `Error invoking remote method '${workspaceFileOperations.openFileExternally.channel}': ${wire}`,
  );
  return {
    message: withErrorWords("dohc could not open this file externally.", received),
    details: readError(received).cause,
  };
}

describe("marked copies", () => {
  it("copies into a fresh folder with the same name and bytes, and leaves the original alone", async () => {
    const scratch = await createTestScratch("marked-copy-");
    const original = join(scratch, "report.bin");
    await writeFile(original, "original bytes");
    const copies = unmarked(join(scratch, "profile"));
    const first = await markedCopyOf(copies, original);
    const second = await markedCopyOf(copies, original);
    expect(basename(first)).toBe("report.bin");
    expect(dirname(first)).not.toBe(dirname(second));
    expect(await readFile(first, "utf8")).toBe("original bytes");
    expect(await readFile(original, "utf8")).toBe("original bytes");
  });

  it.skipIf(process.platform === "win32")(
    "gives the copy no run permission the original lacks",
    async () => {
      const scratch = await createTestScratch("marked-copy-mode-");
      const original = join(scratch, "report.bin");
      await writeFile(original, "bytes");
      await chmod(original, 0o444);
      const copy = await markedCopyOf(unmarked(join(scratch, "profile")), original);
      expect((await stat(copy)).mode & 0o111).toBe(0);
    },
  );

  it("removes earlier runs' copies at start, keeps this run's, and nothing outside", async () => {
    const scratch = await createTestScratch("marked-copy-start-");
    const outside = join(scratch, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "keep.txt"), "keep");
    const original = join(outside, "keep.txt");
    const profile = join(scratch, "profile");
    const earlier = unmarked(profile);
    const current = unmarked(profile);
    await markedCopyOf(earlier, original);
    const kept = await markedCopyOf(current, original);
    await symlink(outside, join(dirname(current.folder), "link"), linkType);
    const other = join(dirname(current.folder), "mine", "open-abc123");
    await mkdir(other, { recursive: true });
    await writeFile(join(other, "keep.txt"), "keep", { mode: 0o444 });
    await removeEarlierMarkedCopies(current);
    expect((await readdir(dirname(current.folder))).sort()).toEqual(
      [basename(current.folder), "mine"].sort(),
    );
    expect(await readdir(other)).toEqual(["keep.txt"]);
    expect(await readFile(kept, "utf8")).toBe("keep");
    expect(await readdir(outside)).toEqual(["keep.txt"]);
  });

  it.each(["quit", "restart"] as const)(
    "keeps what another app saved beside or over a copy on %s, and removes untouched copies",
    async (when) => {
      const scratch = await createTestScratch("marked-copy-save-");
      const original = join(scratch, "Plan.pdf");
      await writeFile(original, "unsigned");
      const profile = join(scratch, "profile");
      const run = unmarked(profile);
      const untouched = await markedCopyOf(run, original);
      const signed = join(dirname(await markedCopyOf(run, original)), "Signed.pdf");
      await writeFile(signed, "signed");
      const replaced = await markedCopyOf(run, original);
      await chmod(replaced, 0o600);
      await writeFile(replaced, "approved");
      if (when === "quit") await removeMarkedCopies(run);
      else await removeEarlierMarkedCopies(unmarked(profile));
      await expect(stat(dirname(untouched))).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFile(signed, "utf8")).toBe("signed");
      expect(await readFile(replaced, "utf8")).toBe("approved");
    },
  );

  it.each(["the copies folder", "this run's folder"] as const)(
    "removes and opens nothing when %s is a link",
    async (linked) => {
      const scratch = await createTestScratch("marked-copy-link-");
      const outside = join(scratch, "outside");
      const profile = join(scratch, "profile");
      const copies = unmarked(profile);
      const run = join(outside, basename(copies.folder));
      await mkdir(join(outside, "earlier"), { recursive: true });
      await mkdir(run);
      await writeFile(join(run, "keep.txt"), "keep");
      if (linked === "the copies folder") {
        await mkdir(profile);
        await symlink(outside, dirname(copies.folder), linkType);
      } else {
        await mkdir(dirname(copies.folder), { recursive: true });
        await symlink(run, copies.folder, linkType);
      }
      await removeMarkedCopies(copies);
      await removeEarlierMarkedCopies(copies);
      expect(await readFile(join(run, "keep.txt"), "utf8")).toBe("keep");
      const failure = await markedCopyOf(copies, join(run, "keep.txt")).catch(
        (error: unknown) => error,
      );
      expect(failure).toMatchObject({ name: "MarkedCopyError" });
      expect(shown(failure, process.platform).message).toBe(
        "dohc could not open this file externally.",
      );
      expect((await readdir(outside)).sort()).toEqual([basename(run), "earlier"].sort());
      expect(await readdir(run)).toEqual(["keep.txt"]);
    },
  );

  it("leaves nothing behind when a copy fails partway", async () => {
    const scratch = await createTestScratch("marked-copy-partial-");
    const original = join(scratch, "report.bin");
    await writeFile(original, "bytes");
    const copies = {
      ...unmarked(join(scratch, "profile")),
      copy: async (_source: string, target: string) => {
        await writeFile(target, "by");
        throw Error("disk full");
      },
    };
    await expect(markedCopyOf(copies, original)).rejects.toMatchObject({ name: "MarkedCopyError" });
    expect(await readdir(copies.folder)).toEqual([]);
  });

  it("makes the copy read-only after marking it, and leaves the original writable", async () => {
    const scratch = await createTestScratch("marked-copy-read-only-");
    const original = join(scratch, "data.bin");
    await writeFile(original, "bytes");
    let writableWhenMarked = false;
    const copy = await markedCopyOf(
      {
        ...systemMarkedCopies(join(scratch, "profile")),
        mark: async (path) => {
          writableWhenMarked = ((await stat(path)).mode & 0o200) !== 0;
        },
      },
      original,
    );
    expect(writableWhenMarked).toBe(true);
    expect((await stat(copy)).mode & 0o222).toBe(0);
    await expect(writeFile(copy, "changed")).rejects.toMatchObject({
      code: expect.stringMatching(/^(EPERM|EACCES)$/),
    });
    expect((await stat(original)).mode & 0o200).not.toBe(0);
  });

  it.skipIf(process.platform !== "win32")("writes the Internet zone mark", async () => {
    const scratch = await createTestScratch("marked-copy-zone-");
    const original = join(scratch, "report.bin");
    await writeFile(original, "bytes");
    await chmod(original, 0o444);
    const copy = await markedCopyOf(systemMarkedCopies(join(scratch, "profile")), original);
    expect(await readFile(`${copy}:Zone.Identifier`, "utf8")).toMatch(
      /^\[ZoneTransfer\]\r\nZoneId=3\r\n/,
    );
    await expect(readFile(`${original}:Zone.Identifier`)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.skipIf(process.platform !== "darwin")(
    "writes the download mark that xattr reads back",
    async () => {
      const scratch = await createTestScratch("marked-copy-quarantine-");
      const file = join(scratch, "report.bin");
      await writeFile(file, "bytes");
      await markAsDownloaded(file, "darwin");
      const { stdout } = await promisify(execFile)("/usr/bin/xattr", [
        "-p",
        "com.apple.quarantine",
        file,
      ]);
      expect(stdout.trim()).toMatch(/^0081;[0-9a-f]{8};dohc;$/);
    },
  );
});
