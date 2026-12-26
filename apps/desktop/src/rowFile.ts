import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { atomicWriteFile, type DurableFileOperations } from "./atomicReplaceFile";

// Serialize the entire read/change/write operation. A failed change leaves the next one free to retry.
export function rowFile<Row>(
  file: string,
  schema: z.ZodType<Row[]>,
  Unreadable: new (cause?: unknown) => Error,
  operations?: DurableFileOperations,
) {
  let queue: Promise<unknown> = Promise.resolve();
  return {
    serial<T>(work: () => Promise<T>): Promise<T> {
      const result = queue.then(work);
      queue = result.catch(() => undefined);
      return result;
    },
    async read(): Promise<Row[]> {
      try {
        return schema.parse(JSON.parse(await readFile(file, "utf8")));
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
        throw new Unreadable(error);
      }
    },
    async write(rows: Row[]) {
      await mkdir(dirname(file), { recursive: true });
      await atomicWriteFile(file, JSON.stringify(rows) + "\n", operations);
    },
  };
}
