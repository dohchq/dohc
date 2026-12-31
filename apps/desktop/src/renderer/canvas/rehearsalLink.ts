import { WorkReference } from "@dohc/workspace-contracts/links";
import { z } from "zod";

// Device-only comparison bookmarks. Never put document contents, record
// values, paths or titles in preferences, or add fields to a shared layout.
const hash = z.string().regex(/^[a-f0-9]{64}$/);
export const Rehearsal = z.object({
  origin: z.uuid(),
  pairs: z.array(
    z.object({
      from: WorkReference,
      to: WorkReference,
      base: hash,
      // New lists keep the two hashes per record in device-local IndexedDB.
      // Older rehearsals still have all the pairs here.
      rowCount: z.int().nonnegative().optional(),
      rows: z.array(z.tuple([hash, hash])).optional(),
    }),
  ),
});
export type Rehearsal = z.infer<typeof Rehearsal>;

export function rehearsalKey(workspaceId: string, canvasId: string) {
  return "dohc:canvas:" + workspaceId + ":rehearsal:" + canvasId;
}
