import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** Launchers also support Node 22.13, before import.meta.main. */
export function isEntryModule(meta: ImportMeta): boolean {
  if (meta.main !== undefined) return meta.main;
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === fileURLToPath(meta.url);
  } catch {
    return false;
  }
}
