// Seeds #general through the checkout CLI. The default `replies` mode makes one post and its
// replies; `posts` makes that many top-level posts, titled `<title> 1` to `<title> N`. The
// Windows-only harness runs this script through scripts/verification/process.mjs, so it lives
// inside a job object (KILL_ON_JOB_CLOSE). Every CLI launcher and worker it starts stops with that
// job, including a worker whose launcher exited abnormally or timed out.
// cwd selects the workspace and DOHC_STATE_DIR names the app profile; both come from the
// harness. Prints one JSON progress line per 50 messages and a final JSON result line.
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const [launcher, title, count, mode = "replies"] = process.argv.slice(2);
const messages = Number(count);
const minimum = mode === "posts" ? 1 : 2;
if (
  !launcher ||
  !title ||
  !["replies", "posts"].includes(mode) ||
  !Number.isSafeInteger(messages) ||
  messages < minimum
) {
  console.error(
    "usage: node seed-chat-cli.mjs <dohc.js launcher> <title> <messages> [replies|posts]\n" +
      "replies: one post and its replies, at least 2 messages. posts: that many top-level posts, at least 1.",
  );
  process.exit(2);
}
const exec = promisify(execFile);
// execFile settles after both pipes close, so stdout is complete before it is parsed.
const dohc = async (args) =>
  (
    await exec(process.execPath, [launcher, ...args], {
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
      timeout: 60000,
    })
  ).stdout;
const post = async (postTitle, body) => {
  const posted = JSON.parse(
    await dohc(["--json", "chat", "post", "general", "--title", postTitle, body]),
  );
  if (typeof posted.threadId !== "string")
    throw Error(`CLI post returned no thread id: ${JSON.stringify(posted)}`);
  return posted.threadId;
};
const progress = (n) => {
  if (n % 50 === 0) console.log(JSON.stringify({ phase: "chat-seed", messages: n }));
};
try {
  const started = performance.now();
  // cliThreadId is the CLI's th_ handle, not the engine id the DOM carries.
  let result;
  if (mode === "posts") {
    const cliThreadIds = [];
    for (let n = 1; n <= messages; n++) {
      cliThreadIds.push(await post(`${title} ${n}`, `Message ${n}`));
      progress(n);
    }
    result = { posts: messages, cliThreadIds };
  } else {
    const threadId = await post(title, "Message 0");
    for (let n = 1; n < messages; n++) {
      await dohc(["chat", "reply", threadId, `Message ${n}`]);
      progress(n + 1);
    }
    result = { cliThreadId: threadId };
  }
  console.log(
    JSON.stringify({
      channel: "general",
      title,
      mode,
      ...result,
      messages,
      seedingObservedMs: performance.now() - started,
    }),
  );
} catch (error) {
  console.error(error.stderr?.trim() || error.message);
  process.exitCode = 1;
}
