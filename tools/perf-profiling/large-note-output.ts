import { constants, copyFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function largeNoteOutput(directory: string | undefined) {
  if (!directory?.trim()) return;
  await mkdir(directory, { recursive: true });
  return {
    write: (name: string, body: string) => writeFile(join(directory, name), body, { flag: "wx" }),
    copy: (name: string, source: string) =>
      copyFile(source, join(directory, name), constants.COPYFILE_EXCL),
  };
}
