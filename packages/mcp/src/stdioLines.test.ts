import { expect, it } from "vitest";
import { MAX_UPLOAD_LINE, messageLines } from "./stdioLines";

const MB = 1024 * 1024;

async function send(messages: string[], chunk = 64 * 1024) {
  const bytes = Buffer.from(messages.map((message) => message + "\n").join(""));
  async function* input() {
    for (let at = 0; at < bytes.length; at += chunk) yield bytes.subarray(at, at + chunk);
  }
  const replies: { id: unknown; error: { message: string } }[] = [];
  const passed: number[] = [];
  for await (const line of messageLines(input(), (reply) => replies.push(JSON.parse(reply))))
    passed.push((JSON.parse(line.toString("utf8")) as { id: number }).id);
  return { passed, replies };
}
const call = (id: number | string, name: string, args: object) =>
  JSON.stringify({ method: "tools/call", params: { name, arguments: args }, jsonrpc: "2.0", id });
const list = (id: number) => JSON.stringify({ jsonrpc: "2.0", id, method: "tools/list" });

it("answers a message over 10 MiB with its size and the limit, and keeps serving", async () => {
  const big = call(2, "dohc_write_file", { path: "a.txt", text: "x".repeat(11 * MB) });
  const { passed, replies } = await send([list(1), big, list(3)]);
  expect(passed).toEqual([1, 3]);
  expect(replies).toHaveLength(1);
  expect(replies[0]!.id).toBe(2);
  expect(replies[0]!.error.message).toContain(`${big.length + 1} bytes`);
  expect(replies[0]!.error.message).toContain(`${10 * MB} bytes`);
});

it("still takes a Collection upload that long, up to its own limit", async () => {
  const upload = (id: string | number, size: number) =>
    call(id, "dohc_dataset", { request: { action: "upload", data: "x".repeat(size) } });
  const { passed, replies } = await send(
    [upload(1, 11 * MB), upload("two", MAX_UPLOAD_LINE), list(3)],
    MB,
  );
  expect(passed).toEqual([1, 3]);
  expect(replies.map(({ id }) => id)).toEqual(["two"]);
  expect(replies[0]!.error.message).toContain(`${MAX_UPLOAD_LINE} bytes`);
});

it("answers the message it refused, whatever its shape, and never ends on one it can't read", async () => {
  const text = "x".repeat(11 * MB);
  const { passed, replies } = await send([
    JSON.stringify({ method: "tools/call", id: -7, params: { text } }),
    `{"id":01,"method":"${text}"}`,
    JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { text } }),
    `{"id":01,"method":"${"x".repeat(MAX_UPLOAD_LINE)}"}`,
    JSON.stringify({ method: "notifications/progress", params: "x".repeat(MAX_UPLOAD_LINE) }),
    list(3),
  ]);
  expect(passed).toEqual([3]);
  expect(replies.map(({ id }) => id)).toEqual([-7, undefined, 1]);
});
