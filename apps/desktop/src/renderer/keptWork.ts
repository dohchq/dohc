import { accountIsOpen, holdAccountWork } from "./listAccount";

type Entry<T> = { id: number; account: string | null | undefined; key: string; value: T };
let made = 0;

/**
 * Unfinished typing that outlives its page, until a page of the same account takes it back. `account` undefined is
 * typing no account owns, in a list kept as files.
 */
export class KeptWork<T> {
  private entries: Entry<T>[] = [];

  constructor() {
    holdAccountWork({
      claim: (account) => {
        for (const entry of this.entries) if (entry.account === null) entry.account = account;
      },
      parked: () =>
        this.entries
          .filter((entry) => !accountIsOpen(entry.account))
          .map(({ id }) => ({ key: `kept:${id}`, settling: false })),
    });
  }

  of(key: string, account: string | null | undefined): T[] {
    return this.entries.flatMap((entry) =>
      entry.key === key && entry.account === account ? [entry.value] : [],
    );
  }

  /** Gives what is there to one page only. */
  take(key: string, account: string | null | undefined): T[] {
    const taken = this.of(key, account);
    this.entries = this.entries.filter((entry) => entry.key !== key || entry.account !== account);
    return taken;
  }

  put(key: string, account: string | null | undefined, values: readonly T[]): void {
    for (const value of values) this.entries.push({ id: ++made, account, key, value });
  }

  /** Whether the open account has any in a workspace. Each key is a JSON list that starts with it. */
  inWorkspace(workspaceId: string): boolean {
    return this.entries.some(
      ({ key, account }) => accountIsOpen(account) && JSON.parse(key)[0] === workspaceId,
    );
  }

  clear(): void {
    this.entries = [];
  }
}
