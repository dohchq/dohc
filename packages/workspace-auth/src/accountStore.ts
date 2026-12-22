import type { ClientBase, QueryConfig } from "pg";

export class AccountStoreMismatch extends Error {
  constructor() {
    super(
      "The account store does not match this relay deployment. Keep both stores stopped and verify their identities.",
    );
  }
}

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
  // If the caller gave up on a statement first, its late warning refuses the next one instead.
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

// This checks identity only. A clone of an enrolled database carries the same row.
export async function checkAccountStore(client: ClientBase, namespace: string | undefined) {
  const query = (text: string) => {
    const config: QueryConfig & { query_timeout: number } = { text, query_timeout: 5000 };
    return client.query(config);
  };
  if (namespace === undefined) {
    // Standalone servers can use a private schema without USAGE on public.
    const result = await query(`SELECT 1 FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = 'dohc_recovery_binding'`);
    if (result.rows.length) throw new AccountStoreMismatch();
    return;
  }
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(namespace))
    throw new AccountStoreMismatch();
  // Account queries and migrations use unqualified names. Refuse a shadow schema.
  try {
    const { rows } = await query(`SELECT singleton, namespace FROM public.dohc_recovery_binding
      WHERE current_schemas(false) = ARRAY['public']::name[] AND NOT pg_is_in_recovery()
        AND to_regclass('public."user"') IS NOT NULL AND to_regclass('public."session"') IS NOT NULL
        AND EXISTS (SELECT 1 FROM public.dohc_migrations)
      LIMIT 2`);
    if (rows.length !== 1 || rows[0].singleton !== true || rows[0].namespace !== namespace)
      throw new AccountStoreMismatch();
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      (error.code === "42P01" || error.code === "42703")
    )
      throw new AccountStoreMismatch();
    throw error;
  }
}

// pg-pool awaits this hook before handing out a new direct connection. An endpoint
// change can happen after startup. Stop the service on a definite mismatch.
export function accountStoreGuard(
  namespace: string | undefined,
  fatal: (message: string) => never,
) {
  return async (client: ClientBase) => {
    refuseUnconfirmedCommits(client);
    // A role, database or connection string can hide warnings, and with them the cancelled wait.
    const showWarnings: QueryConfig & { query_timeout: number } = {
      text: "SET client_min_messages = warning",
      query_timeout: 5000,
    };
    await client.query(showWarnings);
    try {
      await checkAccountStore(client, namespace);
    } catch (error) {
      if (!(error instanceof AccountStoreMismatch)) throw error;
      fatal(error.message);
    }
  };
}
