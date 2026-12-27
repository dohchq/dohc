import { Client } from "pg";

// An unavailable local database skips these suites. CI requires the connection.
// A healthy database can take longer than two seconds under the full JS gate.
export async function postgresAvailable(connectionString: string) {
  const probe = new Client({ connectionString, connectionTimeoutMillis: 30_000 });
  try {
    await probe.connect();
    await probe.end();
    return true;
  } catch (error) {
    if (process.env.DOHC_REQUIRE_POSTGRES === "1")
      throw new Error("DOHC_REQUIRE_POSTGRES=1 but Postgres is unreachable.", { cause: error });
    return false;
  }
}
