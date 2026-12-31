import { LIVE_MARKDOWN_SEED_MAX_BYTES } from "@dohc/live-session-contract/limits";
import { escapeHtml } from "@dohc/workspace-core/html";
import style from "./paragraphCard.css?raw";
import script from "./paragraphReader.js?raw";
import { REPLY_FORMAT } from "./paragraphFile";

// Pass only the reviewed text and opaque return id across this boundary.
// Like the offline story, the only script is the nonce-bound bundled reader.
export function paragraphCard(original: string, id: string) {
  const nonce = crypto.randomUUID().replaceAll("-", "");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'">
<meta name="referrer" content="no-referrer">
<meta name="format-detection" content="telephone=no">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>A paragraph for you</title>
<style nonce="${nonce}">${style}</style>
</head>
<body>
<main data-id="${escapeHtml(id)}" data-format="${REPLY_FORMAT}" data-limit="${LIVE_MARKDOWN_SEED_MAX_BYTES}">
  <header><span aria-hidden="true">¶</span> A paragraph for you <small>Offline</small></header>
  <h1>How would you say it?</h1>
  <p>Edit the words below. Only this paragraph came with the file.</p>
  <details open>
    <summary>Original</summary>
    <p dir="auto" id="original">${escapeHtml(original)}</p>
  </details>
  <noscript>Open this file in a browser with JavaScript enabled to write back.</noscript>
  <section hidden>
    <label for="draft">Your version</label>
    <textarea id="draft" dir="auto" rows="5" autocomplete="off" spellcheck="false" aria-describedby="hint"></textarea>
    <p id="hint">Keep it to one paragraph. Your edits stay in this tab until you save.</p>
    <footer><button id="save" disabled>Save reply</button><span>Then send the downloaded file back yourself.</span></footer>
    <p role="status"></p>
    <button id="confirm" hidden>I have the file</button>
  </section>
</main>
<script nonce="${nonce}">${script}</script>
</body>
</html>`;
}
