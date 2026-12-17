/** How a shown conversation is named to chatsOnScreen, so its Notice reads while it shows. */
export function directScreenKey(conversationId: string): string {
  return `direct:${conversationId}`;
}
