import { describe, expect, it } from "vitest";
import {
  CRASH_REPORT_MAX_BYTES,
  CRASH_REPORT_PATH,
  CRASH_REPORTS_PER_CLIENT_PER_HOUR,
  createCrashReportIntake,
  type CrashReportStore,
  type StoredCrashReport,
} from "./crashReports";

const REPORT = [
  "dohc crash report",
  "",
  "Time: 2026-09-25T10:00:00.000Z",
  "Process: workspace engine",
  "Version: 0.9.0 (latest)",
  "Error: EngineDaemonUnavailableError: Rust engine daemon exited unexpectedly with code 1.",
].join("\n");

function memoryStore() {
  const rows: StoredCrashReport[] = [];
  const store: CrashReportStore = {
    async insert(report) {
      rows.push(report);
      return true;
    },
    async deleteExpired() {
      return 0;
    },
  };
  return { rows, store };
}

function post(body: BodyInit | null, headers: Record<string, string> = {}): Request {
  return new Request(`https://api.example.test${CRASH_REPORT_PATH}`, {
    method: "POST",
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "x-dohc-auth-client-ip": "203.0.113.7",
      ...headers,
    },
    body,
  });
}

describe("crash report intake", () => {
  it("stores the report with its version and answers with an id", async () => {
    const { rows, store } = memoryStore();
    const answer = await createCrashReportIntake({ store })(post(REPORT));
    expect(answer.status).toBe(201);
    expect(answer.body).toEqual({ ok: true, id: rows[0]!.id });
    expect(rows).toEqual([{ id: expect.any(String), appVersion: "0.9.0", body: REPORT }]);
  });

  it("refuses what is not a dohc crash report, and stores nothing", async () => {
    const { rows, store } = memoryStore();
    const intake = createCrashReportIntake({ store });
    const cases: [Request, number][] = [
      [post(REPORT, { "content-type": "application/json" }), 415],
      [post(REPORT, { "content-type": "text/plain; charset=latin1" }), 415],
      [post(REPORT, { origin: "https://example.test" }), 403],
      [post("hello"), 400],
      [post(`${REPORT}\u0000`), 400],
      [post(new Uint8Array([...new TextEncoder().encode(REPORT), 0xff])), 400],
      [post(null), 400],
      [post(REPORT, { "content-length": String(CRASH_REPORT_MAX_BYTES + 1) }), 413],
      [post(`${REPORT}\n${"x".repeat(CRASH_REPORT_MAX_BYTES)}`), 413],
    ];
    for (const [request, status] of cases) {
      expect((await intake(request)).status).toBe(status);
    }
    expect(rows).toEqual([]);
  });

  it("refuses a limited address before reading its body", async () => {
    const { store } = memoryStore();
    const intake = createCrashReportIntake({ store });
    for (let index = 0; index < CRASH_REPORTS_PER_CLIENT_PER_HOUR; index += 1) {
      expect((await intake(post(REPORT))).status).toBe(201);
    }
    let pulled = false;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulled = true;
          controller.enqueue(new TextEncoder().encode(REPORT));
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    const request = new Request(`https://api.example.test${CRASH_REPORT_PATH}`, {
      method: "POST",
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "x-dohc-auth-client-ip": "203.0.113.7",
      },
      body,
      duplex: "half",
    } as RequestInit);
    expect((await intake(request)).status).toBe(429);
    expect(pulled).toBe(false);
  });
});
