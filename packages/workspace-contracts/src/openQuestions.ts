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

const listOf = <Question extends z.ZodType>(question: Question) =>
  z.object({
    questions: z.array(question).max(OPEN_QUESTIONS_MAX),
    /** There are, or may be, more than it lists. Never say nothing needs the person from a list cut short. */
    truncated: z.boolean(),
  });

/** The open questions one read found, the last asked first. */
export const OpenQuestions = listOf(OpenQuestion);
export type OpenQuestions = z.output<typeof OpenQuestions>;

/** An open question in a home on this computer, with where its thread is. The phone's list doesn't say. */
const HomeOpenQuestion = OpenQuestion.extend({
  /** The thread's Group or agent chat, or null for a chat on a file. */
  channelId: id.nullable(),
  lane: z.enum(["posts", "chat"]),
});
/** The open questions in one home on this computer, the last asked first. */
export const HomeOpenQuestions = listOf(HomeOpenQuestion);
export type HomeOpenQuestions = z.output<typeof HomeOpenQuestions>;
