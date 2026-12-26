import type { ChatMessage } from "./workspaceReads";

export const chatMessage = (fields: Partial<ChatMessage> = {}): ChatMessage => ({
  id: "m1",
  threadId: "t1",
  authorKind: "human",
  authorName: "Maya Chen",
  body: "",
  createdAtMs: 1,
  parentMessageId: null,
  attachments: [],
  needsDecision: false,
  decisionState: null,
  options: [],
  optionDetails: [],
  chosenOption: null,
  resolvedByMessageId: null,
  reactions: [],
  ...fields,
});

export const queued = {
  dependsOn: null,
  stage: "queued",
  attempted: false,
  withheld: false,
  pendingSinceMs: null,
  result: null,
} as const;
