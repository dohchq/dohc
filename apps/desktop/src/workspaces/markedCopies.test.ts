import { execFile } from "node:child_process";
import {
  chmod,
  mkdir,
  readFile,
  readdir,
  rename,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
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
import { stageDragCopy } from "./openedCopy";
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
  it.each(["discard", "quit", "restart"] as const)(
    "keeps Save As files and replaced PDFs but removes the untouched drag copy on %s",
    async (when) => {
      const profile = await createTestScratch("drag-save-");
      const run = unmarked(profile);
      const bytes = Buffer.from("%PDF-1.7\nunsigned");
      const first = await stageDragCopy(run.folder, "Plan.pdf", bytes);
      const saved = join(dirname(first.file), "Signed.pdf");
      await writeFile(saved, "signed");
      const other = await stageDragCopy(run.folder, "Plan.pdf", bytes);
      const renamed = join(dirname(other.file), "Previous.pdf");
      await rename(other.file, renamed);
      await writeFile(other.file, "%PDF-1.7\napproved");
      await chmod(other.file, 0o444);
      const edited = await stageDragCopy(run.folder, "Plan.pdf", bytes);
      const original = await stat(edited.file);
      await chmod(edited.file, 0o600);
      await writeFile(edited.file, "%PDF-1.7\nreviewed");
      await utimes(edited.file, original.atime, original.mtime);
      await chmod(edited.file, 0o444);

      if (when === "discard") {
        await first.discard();
        await other.discard();
        await edited.discard();
      } else if (when === "quit") await removeMarkedCopies(run);
      else await removeEarlierMarkedCopies(unmarked(profile));

      await expect(stat(first.file)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFile(saved, "utf8")).toBe("signed");
      expect(await readFile(other.file, "utf8")).toBe("%PDF-1.7\napproved");
      expect(await readFile(renamed)).toEqual(bytes);
      expect(await readFile(edited.file, "utf8")).toBe("%PDF-1.7\nreviewed");
    },
  );

  it("never mistakes a drag saved one folder up for a legacy shared copy on the next start", async () => {
    const profile = await createTestScratch("drag-moved-");
    const run = unmarked(profile);
    const bytes = Buffer.from("%PDF-1.7\nplan");
    const copy = await stageDragCopy(run.folder, "Plan.pdf", bytes);
    const saved = join(dirname(dirname(copy.file)), "Keep.pdf");
    await rename(copy.file, saved);
    const shared = await markedCopyOf(run, saved);
    await removeMarkedCopies(run);
    await expect(stat(shared)).rejects.toMatchObject({ code: "ENOENT" });
    await removeEarlierMarkedCopies(unmarked(profile));
    expect(await readFile(saved)).toEqual(bytes);
  });

  it("skips a redirected drag folder and unrecognized files in an earlier run", async () => {
    const profile = await createTestScratch("drag-link-");
    const run = unmarked(profile);
    const bytes = Buffer.from("%PDF-1.7\nplan");
    const copy = await stageDragCopy(run.folder, "Plan.pdf", bytes);
    const outside = join(profile, "outside");
    await rename(dirname(copy.file), outside);
    await symlink(outside, dirname(copy.file), linkType);
    const old = join(run.folder, "open-abc123", ".dohc");
    await mkdir(old, { recursive: true });
    await writeFile(join(old, "Edited.pdf"), bytes);
    await writeFile(join(run.folder, "notes.txt"), "keep");
    await writeFile(join(dirname(run.folder), "draft.txt"), "draft");

    await removeEarlierMarkedCopies(unmarked(profile));
    expect(await readFile(join(outside, "Plan.pdf"))).toEqual(bytes);
    expect(await readFile(join(old, "Edited.pdf"))).toEqual(bytes);
    expect(await readFile(join(run.folder, "notes.txt"), "utf8")).toBe("keep");
    expect(await readFile(join(dirname(run.folder), "draft.txt"), "utf8")).toBe("draft");
  });

  it("removes only the unfinished copy if marking fails before it becomes read-only", async () => {
    const profile = await createTestScratch("marked-copy-failed-");
    const original = join(profile, "Report.pdf");
    await writeFile(original, "original");
    const run = unmarked(profile);
    let copy = "";
    const mark = async (file: string) => {
      copy = file;
      await writeFile(join(dirname(file), "keep.txt"), "keep");
      throw new Error("Mark failed");
    };
    await expect(markedCopyOf({ ...run, mark }, original)).rejects.toMatchObject({
      name: "MarkedCopyError",
    });
    await expect(stat(copy)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(dirname(copy), "keep.txt"), "utf8")).toBe("keep");
  });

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
    await removeEarlierMarkedCopies(current);
    expect(await readdir(dirname(current.folder))).toEqual([basename(current.folder)]);
    expect(await readFile(kept, "utf8")).toBe("keep");
    expect(await readdir(outside)).toEqual(["keep.txt"]);
  });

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
