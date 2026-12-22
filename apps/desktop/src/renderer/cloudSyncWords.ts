// A synced workspace whose remote does not match main's current session.
// The renderer cannot tell the two causes apart: another account owns the
// remote, or main has not read this account's saved session again since a
// Disconnect that did not finish. Nothing reads it again until Try again or
// a restart, so the words state what failed and promise nothing. Settings,
// About and the Notices row all say this.
export const SYNC_UNCONFIRMED_ACCOUNT =
  "dohc could not confirm this workspace's account, so it is not syncing.";

// A synced workspace while nobody is connected to a server. Disconnecting is
// a choice, not a fault, so the words name the way back and blame nothing.
export const SYNC_NOT_CONNECTED = "This workspace is not syncing until you connect your server.";

// A synced workspace whose sign-in the server stopped accepting. Sign in
// again renews it at the same server, with no Disconnect first.
export const SYNC_SIGN_IN_EXPIRED = "This workspace is not syncing until you sign in again.";

// Progress counts what has moved and never a total: neither side knows one.
const counted = (count: number, one: string, many: string) =>
  `${count.toLocaleString("en")} ${count === 1 ? one : many}`;
export const changesSent = (count: number) => `${counted(count, "change", "changes")} sent`;
// A resumed download counts only what this attempt brought.
export const downloadedFiles = (count: number, resumed: boolean) =>
  `Downloaded ${counted(count, resumed ? "more file" : "file", resumed ? "more files" : "files")} so far.`;
export const SERVER_UNREACHABLE_KEEPS =
  "Server unreachable. Your work is saved on this computer and syncs when the server is back.";
