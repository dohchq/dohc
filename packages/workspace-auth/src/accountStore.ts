import type { ClientBase, Pool, PoolClient, QueryConfig } from "pg";

export class AccountStoreMismatch extends Error {
  constructor() {
    super(
      "The account store does not match this relay deployment. Keep both stores stopped and verify their identities.",
    );
  }
}

/** The database can lose an account change after confirming it, and this connection can't prevent that. */
export class AccountStoreUnsafe extends Error {}

/** The change is committed on this database, but its required copy may lack it. It is not rolled back. */
class AccountChangeUnconfirmed extends Error {
  readonly code = "ACCOUNT_CHANGE_UNCONFIRMED";
  constructor() {
    super("The account change could not be confirmed. It may still take effect.");
  }
}

// When a commit's wait for its required copy is cancelled, Postgres keeps the commit, reports
// success and sends only a warning. The warning's text is translated, so match the function that sends it.
const CANCELLED_REPLICATION_WAIT = "SyncRepWaitForLSN";

/** Makes a statement on this connection fail when Postgres stopped waiting for its commit to be replicated. */
function refuseUnconfirmedCommits(client: ClientBase): void {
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

// Every value but off puts a commit on the database's own disk before confirming it.
const STORED_COMMITS = ["local", "remote_write", "on", "remote_apply"];

/**
 * Makes this connection's commits wait until they are stored, or refuses the database.
 * This runs when a connection opens. Postgres can turn fsync off under an open one, so stop the services before changing it.
 */
export async function requireStoredCommits(client: ClientBase): Promise<void> {
  const query = async (text: string) => {
    const config: QueryConfig & { query_timeout: number } = { text, query_timeout: 5000 };
    return (await client.query(config)).rows[0];
  };
  const found = await query(`SELECT pg_catalog.current_setting('synchronous_commit') AS mode,
    pg_catalog.current_setting('fsync') AS fsync,
    pg_catalog.current_setting('synchronous_standby_names') AS standbys`);
  // Neon runs without fsync: a commit waits for a quorum of its log keepers, as if for a standby.
  // local skips that wait. Another standby's own storage can't be checked from here.
  const neon = found?.fsync === "off" && found.standbys === "walproposer";
  if (found?.fsync !== "on" && !neon) {
    throw new AccountStoreUnsafe(
      "The account database has fsync off, so it can lose account changes it has confirmed. " +
        "Turn fsync on, run sync on the database's host, then start the services again.",
    );
  }
  const stored = neon ? STORED_COMMITS.slice(1) : STORED_COMMITS;
  // Raise off only as far as this database's own disk. on would also wait for a standby that may be down.
  const wanted = stored.includes(found.mode) ? found.mode : neon ? "on" : "local";
  // Setting even a value that is already safe stops a later configuration reload from lowering it.
  const held = await query(
    `SELECT pg_catalog.set_config('synchronous_commit', '${wanted}', false) AS mode`,
  );
  if (held?.mode !== wanted) {
    throw new AccountStoreUnsafe(
      "The account database did not accept a safe synchronous_commit, so it can lose account changes it has confirmed. " +
        "Set synchronous_commit to on for the account database's role, then start the services again.",
    );
  }
}

// pg-pool awaits this hook before handing out a new direct connection. An endpoint
// change can happen after startup. Stop the service on a definite mismatch.
export function accountStoreGuard(
  namespace: string | undefined,
  fatal: (message: string) => never,
) {
  let refused = false;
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
    try {
      await requireStoredCommits(client);
      refused = false;
    } catch (error) {
      // Callers log little or nothing of a failed connection, and some retry every second.
      if (error instanceof AccountStoreUnsafe && !refused) {
        refused = true;
        console.error(error.message);
      }
      throw error;
    }
  };
}

/** A connection unused for this long, pg's default idle time, must answer before it is used again. */
const QUIET_MS = 10_000;

/**
 * Stops the pool handing out connections that the network dropped without telling either end. A quiet one is asked
 * first. When one goes unanswered, it and every connection last heard from before then are replaced.
 */
export function replaceUnanswered(pool: Pool): void {
  const heard = new WeakMap<PoolClient, number>();
  let unanswered = -1;
  pool.on("release", (_error, client: PoolClient & { _activeQuery?: unknown }) => {
    // After a query timeout Better Auth's database driver gives the connection back without an error. pg has no public
    // field for this. It clears this one before a statement's result or error reaches its caller.
    if (!client._activeQuery) return void heard.set(client, performance.now());
    unanswered = performance.now();
    void client.end();
  });

  const connect = pool.connect.bind(pool) as () => Promise<PoolClient>;
  const connectAnswering = async () => {
    for (;;) {
      const client = await connect();
      const last = heard.get(client);
      // A new connection has just answered the account store checks.
      if (last === undefined) return client;
      if (last > unanswered) {
        if (performance.now() - last < QUIET_MS) return client;
        const question = { text: "SELECT 1", query_timeout: 1000 } as QueryConfig;
        if (await client.query(question).then(Boolean, () => false)) return client;
      }
      client.release(true);
    }
  };
  // pool.query passes a callback.
  type Done = (error: unknown, client?: PoolClient, release?: PoolClient["release"]) => void;
  pool.connect = ((done?: Done) => {
    const connected = connectAnswering();
    if (!done) return connected;
    connected.then((client) => done(undefined, client, client.release), done);
  }) as Pool["connect"];
}
