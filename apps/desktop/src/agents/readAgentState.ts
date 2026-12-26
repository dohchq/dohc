import { readFile, rename } from "node:fs/promises";
import { z } from "zod";

// Missing state starts empty. Keep damaged data for inspection and propagate I/O failures.
export async function readAgentState<T>(path: string, row: z.ZodType<T>): Promise<T[]> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  try {
    const parsed = z.array(row).safeParse(JSON.parse(raw));
    if (parsed.success) return parsed.data;
  } catch {}
  await rename(path, `${path}.damaged`);
  return [];
}
