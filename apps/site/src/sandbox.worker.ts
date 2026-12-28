import { attempt } from "./sandbox.ts";

// One run per worker, so an endless loop never holds up the page. No outcome means the engine didn't load.
addEventListener("message", async ({ data }: MessageEvent<string>) =>
  postMessage(await attempt(data).catch(() => null)),
);
