import { escapeHtml } from "@dohc/workspace-core/html";
import { PAPER_FORMAT } from "./order";
import style from "./print.css?raw";
import marks from "./marks.js?raw";
import orderText from "./orderText.js?raw";
import reader from "./reader.js?raw";
import workbench from "./workbench.js?raw";

// Only visible words cross into the page. No Markdown parsing, link destinations,
// document metadata, file names or editor state. All scripts are shipped resources.
export function paperCopy(texts: string[], id: string) {
  const nonce = crypto.randomUUID().replaceAll("-", "");
  const rows = texts.map((text) => `<li><p dir="auto">${escapeHtml(text)}</p></li>`).join("");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; img-src data:; base-uri 'none'; form-action 'none'">
<meta name="referrer" content="no-referrer">
<meta name="format-detection" content="telephone=no">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Paper slips · dohc</title>
<style nonce="${nonce}">${style}</style>
</head>
<body>
<main data-id="${escapeHtml(id)}" data-format="${PAPER_FORMAT}">
  <header>
    <div class="brand"><strong>dohc</strong> / Paper slips <small>Offline</small></div>
    <h1>Edit with scissors.</h1>
    <p>Cut on the dashed lines. Move the ending to the beginning. Try the story out loud.</p>
  </header>
  <noscript>Open this file with JavaScript enabled to print and read the squares.</noscript>
  <section id="table" hidden>
    <h2>From the table</h2>
    <p>Line up the squares in one upright column with gaps. Photograph every square from above. You can leave the words out of the frame.</p>
    <button id="choose">Choose photo</button>
    <input hidden id="file" type="file" accept="image/jpeg,image/png,image/webp">
    <p class="hint">JPEG, PNG or WebP. The photo stays in this tab.</p>
    <canvas hidden aria-label="Photograph of the slips"></canvas>
    <details>
      <summary>Type the codes instead</summary>
      <label for="codes">Enter each full code, top to bottom, separated by spaces.</label>
      <textarea id="codes" rows="3" autocomplete="off" spellcheck="false"></textarea>
      <button class="light" id="check">Check codes</button>
      <button class="light" id="undo">Undo last</button>
      <button class="light" id="clear">Clear</button>
    </details>
    <p role="status"></p>
    <div id="review" hidden>
      <h2>Read it back</h2>
      <ol id="order"></ol>
      <button id="save" disabled>Save order</button>
      <p class="hint">Only the order goes back. In the original note choose Pull apart → Paper slips → Open order. Review the words before you Gather.</p>
      <p role="status" id="saved"></p>
    </div>
  </section>
  <section id="page">
    <div id="tools" hidden>
      <div class="bar"><h2 id="set"></h2><button id="print">Print slips</button></div>
      <p class="hint">A4 or Letter, portrait, single sided. Keep the white edges of the squares. No printer? Tap the slip numbers in order. Tap again to remove one.</p>
    </div>
    <ol id="slips">${rows}</ol>
  </section>
</main>
<script type="module" nonce="${nonce}">${orderText}\n${marks}\n${reader}\n${workbench}</script>
</body>
</html>`;
}
