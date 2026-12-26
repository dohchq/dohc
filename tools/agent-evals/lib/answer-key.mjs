/** The name a recorded answer is kept under: the tool and the one thing it was asked about. */
export const answerKey = (tool, input) =>
  `${tool.replace("mcp__t3-code__", "")} ${input?.number ?? /\/pull\/(\d+)/.exec(input?.url ?? "")?.[1] ?? input?.threadId ?? ""}`;
