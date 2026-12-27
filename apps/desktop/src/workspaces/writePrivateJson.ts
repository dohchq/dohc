import { writeFile } from "node:fs/promises";
import { atomicReplaceFile } from "../atomicReplaceFile";

export function writePrivateJson(file: string, payload: object): Promise<void> {
  return atomicReplaceFile(file, (tmp) =>
    writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 }),
  );
}
