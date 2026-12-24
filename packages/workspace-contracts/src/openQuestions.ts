import { z } from "zod";

const id = z.string().min(1).max(256);

/** The most open questions one read lists. */
export const OPEN_QUESTIONS_MAX = 200;

/**
 * An open question one of the person's own agents asked. It names the question and holds none of its words: a list
 * shows it only once a read of its thread shows that exact message still open.
 */
export const OpenQuestion = z.object({
  workspaceId: id,
  /** A chat holds it when the chat list's entry has this thread. */
  threadId: id,
  messageId: id,
  /** By the asking computer's clock. The relay orders its list by its own log, and a home on this computer by this. */
  askedAtMs: z.int(),
});
export type OpenQuestion = z.output<typeof OpenQuestion>;

/** The open questions one read found, the last asked first. */
export const OpenQuestions = z.object({
  questions: z.array(OpenQuestion).max(OPEN_QUESTIONS_MAX),
  /** There are, or may be, more than it lists. Never say nothing needs the person from a list cut short. */
  truncated: z.boolean(),
});
export type OpenQuestions = z.output<typeof OpenQuestions>;
