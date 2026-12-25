import { once } from "node:events";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { Pool } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { accountStoreGuard } from "./accountStore";
import { createWorkspaceAuth } from "./betterAuth";
import { createPostgresAccountSessions } from "./session";

// Postgres answers a commit whose replication wait was cancelled as a success, with this warning
// just before it is ready again. The text is translated; the routine name is not.
const CANCELLED_WAIT = {
  S: "WARNUNG",
  C: "01000",
  M: "storniere Warten auf synchrone Replikation",
  R: "SyncRepWaitForLSN",
};
const ORDINARY = { S: "WARNING", C: "01000", M: "something else", R: "SomethingElse" };

const closing: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of closing.splice(0).reverse()) await close();
});

function message(type: string, body = Buffer.alloc(0)): Buffer {
  const head = Buffer.alloc(5);
  head.write(type);
  head.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
}

/** One row of text values, as Postgres answers a SELECT. */
function row(values: Record<string, string>): Buffer {
  const count = Buffer.alloc(2);
  count.writeInt16BE(Object.keys(values).length);
  const fields = Object.keys(values).map((name) => {
    const type = Buffer.alloc(18);
    type.writeInt32BE(25, 6);
    type.writeInt16BE(-1, 10);
    return Buffer.concat([Buffer.from(`${name}\0`), type]);
  });
  const cells = Object.values(values).map((value) => {
    const size = Buffer.alloc(4);
    size.writeInt32BE(value.length);
    return Buffer.concat([size, Buffer.from(value)]);
  });
  return Buffer.concat([
    message("T", Buffer.concat([count, ...fields])),
    message("D", Buffer.concat([count, ...cells])),
  ]);
}

/** Reports settings that store every commit. */
function settings(sql: string): Buffer {
  if (sql.includes("set_config")) return row({ mode: "on" });
  if (sql.includes("'fsync'")) return row({ mode: "on", fsync: "on", standbys: "" });
  return Buffer.alloc(0);
}

/** Speaks just enough of the Postgres protocol to finish any statement and warn after the ones `warn` names. */
async function postgres(warn: (sql: string) => Record<string, string> | null): Promise<Pool> {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => undefined);
    let pending = Buffer.alloc(0);
    let started = false;
    let parsed = "";
    const finish = (sql: string) => {
      const fields = warn(sql);
      const notice = fields
        ? message(
            "N",
            Buffer.from(
              Object.entries(fields)
                .map(([key, value]) => `${key}${value}\0`)
                .join("") + "\0",
            ),
          )
        : Buffer.alloc(0);
      const tag = `${sql.trim().split(/\s/)[0]!.toUpperCase()} 1\0`;
      socket.write(
        Buffer.concat([
          settings(sql),
          message("C", Buffer.from(tag)),
          notice,
          message("Z", Buffer.from("I")),
        ]),
      );
    };
    socket.on("data", (bytes) => {
      pending = Buffer.concat([pending, bytes]);
      for (;;) {
        const offset = started ? 1 : 0;
        if (pending.length < offset + 4) return;
        const size = offset + pending.readInt32BE(offset);
        if (pending.length < size) return;
        const type = started ? String.fromCharCode(pending[0]!) : "";
        const body = pending.subarray(offset + 4, size);
        pending = pending.subarray(size);
        if (!started) {
          started = true;
          socket.write(
            Buffer.concat([message("R", Buffer.alloc(4)), message("Z", Buffer.from("I"))]),
          );
        } else if (type === "Q") finish(body.toString("utf8", 0, body.length - 1));
        else if (type === "P") parsed = body.toString().split("\0")[1]!;
        else if (type === "S") finish(parsed);
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const pool = new Pool({
    host: "127.0.0.1",
    port: (server.address() as AddressInfo).port,
    user: "test",
    database: "test",
    max: 1,
    onConnect: accountStoreGuard(undefined, (text) => {
      throw new Error(text);
    }),
  });
  closing.push(
    () => {
      for (const socket of sockets) socket.destroy();
      return new Promise((resolve) => server.close(resolve));
    },
    () => pool.end(),
  );
  return pool;
}

const UNCONFIRMED = { code: "ACCOUNT_CHANGE_UNCONFIRMED" };

describe("a commit Postgres stopped replicating", () => {
  it("never reads as a success, in one statement or a transaction", async () => {
    let cancelled = true;
    const pool = await postgres((sql) =>
      cancelled && /^(with|delete|commit)/i.test(sql) ? CANCELLED_WAIT : null,
    );
    await expect(
      createPostgresAccountSessions(pool).revoke({
        userId: "ana",
        callerSessionId: "phone",
        sessionId: "desktop",
      }),
    ).rejects.toMatchObject(UNCONFIRMED);

    const client = await pool.connect();
    try {
      await client.query("begin");
      await client.query("insert into t values ($1)", [1]);
      await expect(client.query("commit")).rejects.toMatchObject(UNCONFIRMED);
      // The refusal belongs to that commit alone.
      cancelled = false;
      await expect(client.query("commit")).resolves.toMatchObject({ command: "COMMIT" });
    } finally {
      client.release();
    }
  });

  it("asks for warnings before anything else, in case the database hides them", async () => {
    const statements: string[] = [];
    const pool = await postgres((sql) => {
      statements.push(sql);
      return null;
    });
    await pool.query("select 1");
    expect(statements[0]).toBe("SET client_min_messages = warning");
  });

  it("leaves other warnings alone", async () => {
    const pool = await postgres(() => ORDINARY);
    await expect(pool.query("delete from t where id = $1", [1])).resolves.toMatchObject({
      command: "DELETE",
    });
  });

  it("does not report a sign-out that was not confirmed", async () => {
    const pool = await postgres((sql) => (/^delete/i.test(sql) ? CANCELLED_WAIT : null));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const auth = createWorkspaceAuth({
      pool,
      baseURL: "http://localhost:3000",
      secret: "test-secret-with-at-least-32-characters",
    });
    const response = await auth.handler(
      new Request("http://localhost:3000/api/auth/sign-out", {
        method: "POST",
        headers: { authorization: "Bearer a-session-token", origin: "http://localhost:3000" },
      }),
    );
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: "SIGN_OUT_UNCONFIRMED" });
    expect(response.headers.get("set-cookie")).toBeNull();
  });
});
