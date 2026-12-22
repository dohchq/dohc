import type { ClientBase } from "pg";

/** The change is committed on this database, but its required copy may lack it. It is not rolled back. */
export class AccountChangeUnconfirmed extends Error {
  readonly code = "ACCOUNT_CHANGE_UNCONFIRMED";
  constructor() {
    super("The account change could not be confirmed. It may still take effect.");
  }
}

// When a commit's wait for its required copy is cancelled, Postgres keeps the commit, reports
// success and sends only a warning. The warning's text is translated, so match the function that sends it.
const CANCELLED_REPLICATION_WAIT = "SyncRepWaitForLSN";

/** Makes a statement on this connection fail when Postgres stopped waiting for its commit to be replicated. */
export function refuseUnconfirmedCommits(client: ClientBase): void {
  let unconfirmed = false;
  client.on("notice", (notice) => {
    if (notice.routine === CANCELLED_REPLICATION_WAIT) unconfirmed = true;
  });
  // A connection runs one statement at a time, and the warning comes before that statement settles.
  const take = () => {
    const was = unconfirmed;
    unconfirmed = false;
    return was;
  };
  const send = client.query.bind(client) as (...args: unknown[]) => unknown;
  client.query = ((...args: unknown[]) => {
    const done = args.at(-1);
    if (typeof done === "function") {
      return send(...args.slice(0, -1), (error: unknown, result: unknown) => {
        const refused = take();
        if (!error && refused) done(new AccountChangeUnconfirmed());
        else done(error, result);
      });
    }
    const sent = send(...args);
    if (!(sent instanceof Promise)) return sent;
    return sent.then(
      (result) => {
        if (take()) throw new AccountChangeUnconfirmed();
        return result;
      },
      (error) => {
        take();
        throw error;
      },
    );
  }) as typeof client.query;
}
