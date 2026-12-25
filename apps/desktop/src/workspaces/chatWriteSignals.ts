import { ChangeSignals } from "./changeSignals";

const chatWrites = new ChangeSignals();

export function signalChatWrite(workspaceId: string): void {
  chatWrites.signal(workspaceId);
}

export function subscribeChatWrites(workspaceId: string, listener: () => void): () => void {
  return chatWrites.subscribe(workspaceId, listener);
}
