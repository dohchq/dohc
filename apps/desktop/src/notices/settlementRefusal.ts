// Keep this message equal to moment_apply::pending::BINDING_CHANGED.
export const SETTLEMENT_BINDING_CHANGED =
  "This file's name, location, or sharing changed before this save arrived. Open the file to continue.";

// Keep this message equal to settlement_publication::REFUSAL_MESSAGE. It can
// cover several saves of one file.
export const SETTLEMENT_ATTRIBUTION_REFUSED =
  "dohc could not verify who changed this file. The file will share without author names.";

// Keep this message equal to relay::SHARE_CHAT_REFUSED: a chat message, comment
// or reaction a joined workspace sent that the server refused.
export const SHARE_CHAT_REFUSED =
  "The server refused this chat message. dohc set it aside and kept sending later ones.";

// Keep this message equal to relay::SHARE_COMMENT_LEVEL_LOWERED: a received
// canvas's comment dohc set aside unsent once the share no longer took comments.
export const SHARE_COMMENT_LEVEL_LOWERED =
  "The share no longer takes comments. dohc kept this comment here and did not send it.";

// Keep this message equal to relay::SHARE_CHAT_WITHHELD: a post in a received
// canvas's Room dohc set aside unsent once the Room didn't take its author's posts.
export const SHARE_CHAT_WITHHELD =
  "This Room wasn't taking your posts when dohc tried to send this message. dohc kept it here and won't send it.";
