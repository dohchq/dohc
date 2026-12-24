import { z } from "zod";

/** What a file that two computers changed apart holds now, and what each saved. */
export const ConflictReview = z.object({
  /** Names the texts shown. An answer that carries it is refused once they change. */
  id: z.string().min(1).max(200),
  /** One side, text dohc joined from changes made apart, or an edit made since. */
  file: z.enum(["side", "joined", "edited"]),
  /** Each computer's last save, when dohc is certain which computer made it. */
  saves: z.array(
    z.object({
      id: z.string().min(1).max(512),
      thisComputer: z.boolean(),
      savedAtMs: z.number().int(),
      text: z.string(),
    }),
  ),
});
export type ConflictReview = z.infer<typeof ConflictReview>;
