import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { signS3Request } from "./relaySnapshot";
import { openSecondCopyBucket } from "./secondCopyBucket";

const cleanups: (() => Promise<void>)[] = [];
export async function stopFakeS3(): Promise<void> {
  for (const cleanup of cleanups.splice(0)) await cleanup();
}
const credentials = { region: "auto", accessKeyId: "id", secretAccessKey: "secret" };
export const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** What one request gets instead of the normal answer. "lost" does the work, then drops the reply. */
export type Fault = number | "RequestTimeout" | "drop" | "lost" | "silent" | undefined;

/** S3 as the second copy uses it: signed, create-once PUTs, GETs, and listings of up to `pageSize` names. */
export async function fakeS3(
  behavior: {
    fault?: (request: { method: string; name: string; count: number }) => Fault;
    pageSize?: number;
    /** Looks whether a name is free, then stores a little later, as storage without a real condition would. */
    lateStoreMs?: number;
    ignoresCondition?: boolean;
    /** Answers "taken" but replaces the object anyway. */
    replacesOnRefusal?: boolean;
    /** Keeps the rule for a name's first 8 writes only, then replaces the object and answers this. */
    afterRace?: 200 | 412;
    /** Answers a listing or a read as of this many stored objects ago. */
    listsBehind?: number;
    readsBehind?: number;
    listsOnlyNewest?: boolean;
    remembersMissing?: boolean;
    listing?: (body: string) => string;
  } = {},
) {
  const objects = new Map<string, Buffer>(),
    missing = new Set<string>(),
    writes = new Map<string, number>(),
    requests: string[] = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url!, "http://s3.invalid"),
      query = Object.fromEntries(url.searchParams),
      method = request.method!;
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", async () => {
      requests.push(method);
      const fault = behavior.fault?.({
        method,
        name: url.pathname.split("/").slice(2).join("/"),
        count: requests.length,
      });
      const answer = (status: number, body: Buffer | string = "") => {
        if (fault === "lost") request.socket.destroy();
        else response.writeHead(status).end(body);
      };
      const fail = (status: number, code: string) =>
        answer(status, `<Error><Code>${code}</Code></Error>`);
      if (fault === "drop") return void request.socket.destroy();
      if (fault === "silent") return;
      if (typeof fault === "number") return fail(fault, "Fault");
      // S3 answers a slow upload with this 400.
      if (fault === "RequestTimeout") return fail(400, fault);
      const body = Buffer.concat(chunks),
        names = ["content-md5", "host", "if-none-match", "x-amz-content-sha256", "x-amz-date"];
      const headers = Object.fromEntries(
        names.flatMap((name) =>
          request.headers[name] ? [[name, String(request.headers[name])]] : [],
        ),
      );
      const expected = signS3Request({
        method,
        path: url.pathname,
        query,
        headers,
        ...credentials,
      });
      if (request.headers.authorization !== expected) return fail(403, "SignatureDoesNotMatch");
      if (createHash("sha256").update(body).digest("hex") !== headers["x-amz-content-sha256"])
        return fail(400, "BadDigest");
      const [, bucket, ...rest] = url.pathname.split("/"),
        name = rest.join("/");
      if (bucket !== "copy") return fail(404, "NoSuchBucket");
      if (method === "PUT") {
        if (createHash("md5").update(body).digest("base64") !== headers["content-md5"])
          return fail(400, "InvalidDigest");
        const write = (writes.get(name) ?? 0) + 1;
        writes.set(name, write);
        if (behavior.afterRace && write > 8) {
          objects.set(name, body);
          return answer(behavior.afterRace);
        }
        // Without the header, S3 replaces the object.
        const taken =
          headers["if-none-match"] === "*" && objects.has(name) && !behavior.ignoresCondition;
        if (taken && behavior.replacesOnRefusal) objects.set(name, body);
        if (taken) return fail(412, "PreconditionFailed");
        if (behavior.lateStoreMs) await pause(behavior.lateStoreMs);
        objects.set(name, body);
        return answer(200);
      }
      const asOf = (behind = 0) => [...objects.keys()].slice(0, objects.size - behind);
      if (name) {
        const there = asOf(behavior.readsBehind).includes(name) && !missing.has(name);
        if (!there && behavior.remembersMissing) missing.add(name);
        if (!there) return fail(404, "NoSuchKey");
        return answer(200, objects.get(name));
      }
      if (query["list-type"] !== "2") return fail(400, "InvalidArgument");
      const all = asOf(behavior.listsBehind)
        .filter((key) => key.startsWith(query.prefix!) && key > (query["start-after"] ?? ""))
        .sort()
        .slice(behavior.listsOnlyNewest ? -1 : 0);
      const page = all.slice(0, behavior.pageSize ?? 1000);
      const listing = `<ListBucketResult><Prefix>${query.prefix}</Prefix><KeyCount>${page.length}</KeyCount><IsTruncated>${page.length < all.length}</IsTruncated>${page.map((key) => `<Contents><Key>${key}</Key></Contents>`).join("")}</ListBucketResult>`;
      answer(200, behavior.listing?.(listing) ?? listing);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  );
  const endpoint = new URL(`http://127.0.0.1:${(server.address() as { port: number }).port}`);
  const open = (
    options?: Parameters<typeof openSecondCopyBucket>[1],
    bucket = "copy",
    line = endpoint,
  ) => openSecondCopyBucket({ endpoint: line, bucket, ...credentials }, options);
  return { objects, requests, open, endpoint, behavior };
}
