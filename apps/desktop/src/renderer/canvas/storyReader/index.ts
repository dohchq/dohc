import { escapeHtml } from "@dohc/workspace-core/html";
import type { PortableStory } from "../portableStory";
import { prose } from "./prose";
import style from "./reader.css?raw";
import script from "./reader.js?raw";

const imageUrl = /^data:image\/(?:png|webp);base64,[A-Za-z0-9+/]+={0,2}$/;

const arrow = '<span aria-hidden="true">→</span>';

function ordinal(n: number) {
  return String(n).padStart(2, "0");
}

function page(story: PortableStory, index: number, routed: boolean): string {
  const { title, body, exits } = story.stops[index]!;
  const name = escapeHtml(title);
  const next: typeof exits =
    routed || index + 1 === story.stops.length ? exits : [{ to: index + 1 }];
  const choices = next.map(({ to, label }) => {
    const destination = story.stops[to];
    if (!Number.isInteger(to) || !destination) throw Error("A choice leads outside the story.");
    return `<a href="#s${to}" data-stop="${ordinal(to + 1)}"><bdi>${escapeHtml(label?.trim() || destination.title)}</bdi>${arrow}</a>`;
  });
  const number = ordinal(index + 1);
  let folio = `${number} / ${ordinal(story.stops.length)}`;
  let content: string;
  if (body.kind === "note") {
    const heading = body.markdown.trimStart().match(/^#\s+(.+)/)?.[1];
    if (heading && heading !== title) {
      const caption = title.startsWith(number + " ") ? title.slice(number.length + 1) : title;
      folio += `<bdi>${escapeHtml(caption)}</bdi>`;
    }
    content = `<div class="prose" data-source="${escapeHtml(body.markdown)}">${prose(body.markdown, title)}</div>`;
  } else {
    if (!imageUrl.test(body.url)) throw Error("This picture needs an embedded image.");
    content = `<h2 dir="auto">${name}</h2><img src="${body.url}" alt="${name}">`;
  }
  return `<article id="s${index}" tabindex="-1" aria-label="${name}" class="${body.kind === "note" ? "note" : "image"}">
    <section><div class="folio">${folio}</div>${content}</section>
    <nav aria-label="Continue">${choices.join("")}</nav>
  </article>`;
}

// The only executable bytes are the bundled reader. The document is also a
// complete, ordered print edition if a mail or file viewer disables scripts.
export function renderStory(story: PortableStory): string {
  const { stops, start } = story;
  if (!Number.isInteger(start) || !stops[start]) throw Error("Choose a starting stop.");
  const routed = stops.some((stop) => stop.exits.length > 0);
  const title = escapeHtml(story.title);
  const nonce = crypto.randomUUID().replaceAll("-", "");
  const numbered = stops.every((stop, i) => stop.title.startsWith(ordinal(i + 1) + " "));
  const contents = stops.map((stop, i) => {
    const number = numbered ? "" : `<small aria-hidden="true">${ordinal(i + 1)}</small>`;
    return `<a href="#s${i}">${number}<bdi>${escapeHtml(stop.title)}</bdi></a>`;
  });
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'">
<meta name="referrer" content="no-referrer">
<meta name="format-detection" content="telephone=no">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style nonce="${nonce}">${style}</style>
</head>
<body>
<header>
  <h1 dir="auto">${title}</h1>
  <nav hidden aria-label="Story">
    <button id="back"><span aria-hidden="true">←</span> Back</button>
    <button id="all" aria-haspopup="dialog">All stops</button>
    <button class="primary" id="write"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2" y="5" width="20" height="14" rx="2"/><path d="m3 6 9 7 9-7"/></svg>Write back</button>
  </nav>
</header>
<noscript><p>To compare or reply, open this file in a browser with JavaScript enabled.</p></noscript>
<main data-start="${start}">
  ${stops.map((_, i) => page(story, i, routed)).join("\n")}
  <section id="pair" hidden tabindex="-1" aria-label="Compare">
    <div class="pickers">
      <select id="left" aria-label="Left stop"></select>
      <button id="swap" aria-label="Swap sides" title="Swap sides"><span aria-hidden="true">⇄</span>Swap sides</button>
      <select id="right" aria-label="Right stop"></select>
    </div>
    <div id="pictures">
      <div id="frame">
        <img id="under" alt="" draggable="false">
        <img id="over" alt="" draggable="false">
        <input id="seam" type="range" min="0" max="100" value="50" aria-label="Sweep between pictures">
        <div aria-hidden="true" id="handle"><span>‹ ›</span></div>
      </div>
      <div class="tools">
        <span id="guide"></span>
        <button id="center">Center</button>
        <button id="difference" aria-pressed="false">Difference</button>
        <button id="enlarge">Enlarge</button>
      </div>
      <fieldset id="picks">
        <legend>Pick one for your reply</legend>
        <button id="pick-left"><img alt=""><bdi></bdi></button>
        <button id="pick-right"><img alt=""><bdi></bdi></button>
      </fieldset>
    </div>
    <p id="excerpt-hint" hidden>Select a passage in either note to add it to your reply.</p>
    <div id="letters" hidden></div>
  </section>
  <button id="take" class="primary" hidden>Add to reply</button>
  <section id="answer" hidden aria-labelledby="answer-title">
    <h2 id="answer-title">Write back</h2>
    <p id="hint">Your draft stays in this tab. Save the file and send it yourself.</p>
    <div id="original">
      <select id="source" aria-label="Original note"></select>
      <button id="use">Start with this note</button>
    </div>
    <textarea id="draft" dir="auto" aria-label="Your reply" aria-describedby="hint" autocomplete="off" spellcheck="false" rows="8"></textarea>
    <div class="tools" id="delivery">
      <label>Name on file (optional)
        <input id="sign" type="text" dir="auto" autocomplete="off" spellcheck="false" aria-describedby="filename">
      </label>
      <bdi id="filename">Reply.md</bdi>
      <button id="save" class="primary" disabled>Save reply (.md)</button>
    </div>
    <div class="tools" id="receipt">
      <p role="status"></p>
      <button id="confirm" hidden>I have the file</button>
    </div>
  </section>
</main>
<footer hidden>
  <button id="again">Restart</button>
  <button id="print">Print story</button>
</footer>
<dialog aria-labelledby="contents">
  <div class="tools"><h2 id="contents">All stops</h2><button id="close" aria-label="Close all stops">×</button></div>
  <nav aria-label="All stops">${contents.join("")}</nav>
  <div class="tools"><button id="compare">Compare pictures</button><button id="read">Read two notes</button></div>
</dialog>
<script nonce="${nonce}">${script}</script>
</body>
</html>`;
}
