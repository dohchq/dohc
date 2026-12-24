import { z } from "zod";

export const ConflictSaveId = z.string().min(1).max(512);

/** A question about a text file that two computers changed apart. */
export const ConflictReview = z.object({
  /** Names both sides. An answer that carries it is refused once either changes. */
  id: z.string().min(1).max(200),
  /** Whether the file was edited after the question opened. */
  edited: z.boolean(),
  /**
   * Each computer's last save, where the file holds none of them: dohc joined
   * them, or someone edited it since. Empty unless every one is certain.
   */
  saves: z.array(
    z.object({
      id: ConflictSaveId,
      thisComputer: z.boolean(),
      savedAtMs: z.number().int(),
      text: z.string(),
    }),
  ),
});
export type ConflictReview = z.infer<typeof ConflictReview>;
