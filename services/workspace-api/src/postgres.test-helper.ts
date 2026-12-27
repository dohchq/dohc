import { Client } from "pg";

// Match the auth and migration tests. Under the full JS gate a healthy database
// can take longer than two seconds to accept a new connection.
export async function postgresReachable(connectionString: string): Promise<boolean> {
  const probe = new Client({ connectionString, connectionTimeoutMillis: 30_000 });
  try {
    await probe.connect();
    return true;
  } catch (error) {
    if (process.env.DOHC_REQUIRE_POSTGRES === "1") throw error;
    return false;
  } finally {
    await probe.end();
  }
}
