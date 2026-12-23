// Deleting a chat message: the wire contract between the relay, the desktop app, the owner's CLI and the browser. The
// relay is the only authority.

/**
 * POST {threadId} → {messageId, threadId, deletedAtMs}. Deletes a message in a Group or a file's Comments: the
 * workspace's owner any message. Every refusal answers not-found.
 */
export const MESSAGE_DELETE_ROUTE = "/sync/:workspaceId/chat/messages/:messageId/delete";

/** The longest message or thread id any door takes to delete a message. */
export const MESSAGE_DELETE_ID_MAX_CHARS = 512;

// A failed delete's words on the desktop, in the CLI and on the share page.
// The failure leads; the refusal or the offline words follow it. The relay
// answers not-found to every refused delete, so the refusal fits a message
// that is gone or one the person can't delete.
export const MESSAGE_DELETE_FAILED = "dohc could not delete the message.";
export const MESSAGE_DELETE_REFUSED = "It is gone, or you can't delete it.";
export const MESSAGE_DELETE_OFFLINE = "Deleting needs a connection.";
