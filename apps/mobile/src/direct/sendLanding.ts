/**
 * What a direct message's send may still touch once it settles. Conversations go by their key: the conversation's ID,
 * or for one not yet created, the person it's to. When the screen has moved to another conversation meanwhile, the
 * composer and history on it are that one's, so the send only takes its own draft.
 */
export function sendLanding(sentFrom: string, onScreen: string | null, mounted: boolean) {
  const here = onScreen === sentFrom;
  return { takeDraft: !here || !mounted, clear: here, paint: here };
}
