import { createHash, randomUUID } from "node:crypto";
import { Agent as HttpAgent, request as httpRequest } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { setTimeout as delay } from "node:timers/promises";
import { canonicalQuery, signS3Request, type SnapshotStorage as S3Bucket } from "./relaySnapshot";

/**
 * The storage calls a live second copy needs (docs/engineering/adr/0026-saved-means-two-places.md).
 * Each one tries again after a passing failure, until its time is up.
 */
export interface SecondCopyBucket {
  /**
   * Stores an object unless its name is taken. "exists" can also mean that an earlier try of this same call
   * arrived and its answer was lost, so read the object to see whose it is. After an error the object may
   * still arrive, so only the same bytes may be sent under that name again. Aborting the signal is such an error.
   */
  put(name: string, body: Buffer, signal?: AbortSignal): Promise<"created" | "exists">;
  get(name: string, signal?: AbortSignal): Promise<Buffer | null>;
  /** Every name that starts with the prefix and sorts after `after`, in order. */
  list(prefix: string, after?: string): Promise<string[]>;
}

/** Plain names only, so that no URL, listing or proxy on the way can spell one differently. */
const plainName = /^[A-Za-z0-9][A-Za-z0-9_.-]*(\/[A-Za-z0-9][A-Za-z0-9_.-]*)*$/;
interface Answer {
  status: number;
  body: Buffer;
}
const errorCode = (answer: Answer) =>
  /<Code>([A-Za-z0-9]{1,64})<\/Code>/.exec(answer.body.toString("utf8"))?.[1];
/** Failures that can pass. 409 answers a create that collided with another one still being decided. */
const passing = (answer: Answer) =>
  [408, 409, 429].includes(answer.status) ||
  (answer.status >= 500 && answer.status !== 501) ||
  (answer.status === 400 && errorCode(answer) === "RequestTimeout");
const refused = (answer: Answer) => {
  const code = errorCode(answer);
  return new Error(
    `The second copy's storage answered HTTP ${answer.status}${code ? ` ${code}` : ""}. Check the bucket, credentials and endpoint.`,
  );
};

export function openSecondCopyBucket(
  bucket: S3Bucket,
  { tryForMs = 30_000, silentForMs = 5_000 } = {},
): SecondCopyBucket {
  const secure = bucket.endpoint.protocol === "https:";
  const agent = new (secure ? HttpsAgent : HttpAgent)({ keepAlive: true });

  const sendOnce = (
    method: "GET" | "PUT",
    path: string,
    query: Record<string, string>,
    body: Buffer,
    signal: AbortSignal,
    onSize: (bytes: number) => void,
  ) => {
    const headers: Record<string, string> = {
      host: bucket.endpoint.host,
      "x-amz-content-sha256": createHash("sha256").update(body).digest("hex"),
      "x-amz-date": new Date().toISOString().replace(/[-:]|\.\d{3}/g, ""),
    };
    if (method === "PUT") {
      headers["if-none-match"] = "*";
      // S3 refuses an object for a bucket with Object Lock retention without Content-MD5.
      headers["content-md5"] = createHash("md5").update(body).digest("base64");
    }
    const authorization = signS3Request({ method, path, query, headers, ...bucket });
    const search = canonicalQuery(query);
    return new Promise<Answer>((resolve, reject) => {
      const request = (secure ? httpsRequest : httpRequest)(
        new URL(path + (search && `?${search}`), bucket.endpoint),
        {
          method,
          agent,
          signal,
          timeout: silentForMs,
          headers: { ...headers, authorization, "content-length": String(body.length) },
        },
        (response) => {
          onSize(Number(response.headers["content-length"] ?? 0));
          const chunks: Buffer[] = [];
          let received = 0;
          response.on("data", (chunk: Buffer) => {
            chunks.push(chunk);
            onSize((received += chunk.length));
          });
          response.on("error", reject);
          response.on("end", () =>
            resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks) }),
          );
        },
      );
      request.on("timeout", () => request.destroy(new Error("The storage went silent.")));
      request.on("error", reject);
      request.end(body);
    });
  };

  /** Any answer that settles the call. Passing failures are tried again until the time is up. */
  const send = async (
    method: "GET" | "PUT",
    path: string,
    query: Record<string, string> = {},
    body: Buffer = Buffer.alloc(0),
    stopped?: AbortSignal,
  ) => {
    const late = new AbortController(),
      signal = stopped ? AbortSignal.any([late.signal, stopped]) : late.signal,
      started = performance.now();
    let until = 0,
      timer: NodeJS.Timeout | undefined;
    // Each MiB of a large object allows a second more, or a slow connection could never finish it. An answer
    // doesn't have to say how large it is, so what arrives counts too.
    const allowFor = (bytes: number) => {
      const end = started + tryForMs + Math.ceil(bytes / 1024);
      if (end <= until) return;
      until = end;
      clearTimeout(timer);
      timer = setTimeout(
        () => late.abort(new Error("The time is up.")),
        Math.max(0, until - performance.now()),
      );
    };
    allowFor(body.length);
    let failure: unknown;
    try {
      for (let wait = 100; ; wait = Math.min(wait * 2, 2_000)) {
        try {
          stopped?.throwIfAborted();
          const answer = await sendOnce(method, path, query, body, signal, allowFor);
          if (!passing(answer)) return answer;
          failure = refused(answer);
        } catch (error) {
          stopped?.throwIfAborted();
          // Running out of time says less than the failure before it.
          if (!signal.aborted || failure === undefined) failure = error;
        }
        if (performance.now() + wait >= until)
          throw new Error("The second copy's storage could not be reached in time.", {
            cause: failure,
          });
        await delay(wait, undefined, { signal: stopped });
      }
    } finally {
      clearTimeout(timer);
    }
  };

  const objectPath = (name: string) => {
    if (!plainName.test(name)) throw new Error(`Not a second copy object name: ${name}`);
    return `/${bucket.bucket}/${name}`;
  };

  return {
    async put(name, body, signal) {
      const answer = await send("PUT", objectPath(name), {}, body, signal);
      if (answer.status === 200) return "created";
      if (answer.status === 412) return "exists";
      throw refused(answer);
    },
    async get(name, signal) {
      const answer = await send("GET", objectPath(name), {}, undefined, signal);
      if (answer.status === 200) return answer.body;
      // A missing bucket is also a 404, and must not look like an empty place in the log.
      if (answer.status === 404 && errorCode(answer) === "NoSuchKey") return null;
      throw refused(answer);
    },
    async list(prefix, after = "") {
      const names: string[] = [];
      for (let last = after; ; last = names.at(-1)!) {
        const answer = await send("GET", `/${bucket.bucket}`, {
          "list-type": "2",
          prefix,
          ...(last && { "start-after": last }),
        });
        if (answer.status !== 200) throw refused(answer);
        const text = answer.body.toString("utf8");
        const page = [...text.matchAll(/<Key>([^<]*)<\/Key>/g)].map((match) => match[1]!);
        const more = /<IsTruncated>(true|false)<\/IsTruncated>/.exec(text)?.[1];
        // A listing that skips a name could hide that another server took over.
        let previous = last;
        for (const name of page) {
          if (!plainName.test(name) || !name.startsWith(prefix) || name <= previous)
            throw new Error("The second copy's storage returned a listing that is out of order.");
          previous = name;
        }
        const count = /<KeyCount>(\d+)<\/KeyCount>/.exec(text)?.[1];
        if (
          more === undefined ||
          (more === "true" && !page.length) ||
          // A body can end early without an error, after it said that nothing more follows.
          !text.trimEnd().endsWith("</ListBucketResult>") ||
          (count !== undefined && Number(count) !== page.length)
        )
          throw new Error("The second copy's storage returned an incomplete listing.");
        names.push(...page);
        if (more === "false") return names;
      }
    },
  };
}

const ROUNDS = 4;
const WRITERS = 8;

/**
 * Refuses storage that a second copy can't trust: each name must be used once, and reads and listings must show
 * a new object straight away. It asks from one place and only for a moment, so it catches storage that plainly
 * breaks these rules and can't prove that storage never will. The server may not delete, so its small objects
 * stay under `check/`.
 */
export async function checkSecondCopyBucket(bucket: SecondCopyBucket): Promise<void> {
  const prefix = `check/${randomUUID()}/`,
    names: string[] = [];
  const unfit = (problem: string) =>
    new Error(`This storage can't hold a second copy: ${problem} Use storage that supports it.`);
  // Asking before anything is there also catches storage that remembers the empty answer.
  if ((await bucket.list(prefix)).length) throw unfit("it lists objects that were never stored.");
  for (let round = 0; round < ROUNDS; round++) {
    const name = prefix + round;
    if (await bucket.get(name)) throw unfit("it returns an object that was never stored.");
    const bodies = Array.from({ length: WRITERS }, () => Buffer.from(randomUUID()));
    const answers = await Promise.all(bodies.map((body) => bucket.put(name, body)));
    const winners = bodies.filter((_, writer) => answers[writer] === "created");
    if (winners.length > 1) throw unfit("it let two writers use the same name.");
    const stored = await bucket.get(name);
    if (!stored) throw unfit("a read right after a write didn't find the object.");
    // Nobody is told "created" when the winner's answer was lost. Then any one of the bodies may be there.
    if (!(winners.length ? winners : bodies).some((body) => body.equals(stored)))
      throw unfit("it kept different bytes from the ones it accepted.");
    const listed = await bucket.list(prefix, names.at(-1));
    if (listed.length !== 1 || listed[0] !== name)
      throw unfit("a listing right after a write didn't show the object.");
    names.push(name);
    if ((await bucket.put(name, Buffer.from(randomUUID()))) === "created")
      throw unfit("it let a later write replace an object.");
    if (!(await bucket.get(name))?.equals(stored))
      throw unfit("a refused write changed an object.");
  }
  if ((await bucket.list(prefix)).join() !== names.join())
    throw unfit("a listing left out objects.");
}
