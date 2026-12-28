// A question shown in dohc must be answerable through the desktop bridge.
// The dialog reads these limits without loading the validation schemas.
export const AGENT_QUESTION_LIMITS = {
  requestIdChars: 512,
  questions: 20,
  questionChars: 20_000,
  options: 50,
  // An option value, its fallback label or a custom entry in a multi-select answer.
  entryChars: 2_000,
  answerChars: 20_000,
} as const;
