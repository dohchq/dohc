import { AppBackendRuntimeError, type AppOperationRefusal } from "@dohc/app-backend-runtime";

/** Main turned a request away and sent nothing. A Collection's own rules can refuse with any code, so only this kind says so. */
export class NothingSent extends AppBackendRuntimeError {}

// What a change's page hears when nothing ran, so it keeps the change as it was.
export const OTHER_ACCOUNT: AppOperationRefusal = {
  code: "other_account",
  message: "This change was made in another account. It waits until that account signs in.",
};
export const MOVED: AppOperationRefusal = {
  code: "moved",
  message: "This Collection is on a server now. Try again.",
};
export const LET_GO: AppOperationRefusal = {
  code: "let_go",
  message: "This change was discarded in another window, or is settled.",
};
/** `known`: how many changes main remembers as let go of. Past its limit it can't tell of another, so it sends none. */
export const tooManyLetGo = (known: number, limit: number): AppOperationRefusal => ({
  code: "let_go_full",
  message: `dohc remembers at most ${limit} finished list changes until it closes, and it has ${known}. Close dohc and open it again to go on.`,
});

/** Whose change a window's request is, and whether its page takes the Collection for one on this computer alone. */
export interface MadeBy {
  account?: string | null;
  onlyHere?: boolean;
}
/** Whether main turns the change away: `signedIn` is the account with a session now. A list on this computer takes its change whoever that is. */
export const notTheirs = ({ account, onlyHere }: MadeBy, signedIn: string | null): boolean =>
  account !== undefined && !onlyHere && (account === null || signedIn !== account);
