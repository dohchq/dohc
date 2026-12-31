import { copyText, print } from "dohc/app";
import { label, landscape, palette, renderPage, sheet } from "./book.js";
import {
  archive,
  chars,
  find,
  firstEdition,
  inks,
  leaf,
  limits,
  markdown,
  reopen,
  select,
  tidy,
} from "./notes.js";

const el = (id) => document.getElementById(id);
const on = (id, fn) => el(id).addEventListener("click", fn);
function button(text, click) {
  const node = document.createElement("button");
  node.textContent = text;
  node.addEventListener("click", click);
  return node;
}

const example = {
  name: "Crossings.md",
  text: `# 2024-02-24
The little ferry has two names, one painted over the other.
Wind off the water smells of oranges.
# 2024-03-09
At six the ferry brings the bread, still warm.
The baker wears a blue coat.
# 2024-04-17
Today I rode the ferry just to see the island get small.
# 2024-06-01
A blue bicycle on the ferry, a gull on each handlebar.
# 2024-08-30
The ferry bell rang twice for the last swimmer.
# 2024-09-12
No ferry until spring.
The blue doors of the ticket office are shut.
# 2025-03-14
Before I saw the ferry I heard the bell.`,
};

const sample = archive([example]);
const preview = {
  ...firstEdition(sample),
  title: "Crossings",
  dedication: "For the early risers.",
};
for (const i of [3, 1, 0]) el("example").firstElementChild.append(renderPage(preview, i));

let data;
let book;
let active;
let history = [];
let typing = false;
let scenery;
let reading = false;
let adding = false;

function screen(id, focus) {
  for (const name of ["start", "studio", "handoff"]) el(name).hidden = name !== id;
  el("actions").hidden = id !== "studio";
  el("resume").hidden = id !== "start" || !book;
  el("edit").hidden = id !== "handoff";
  window.scrollTo(0, 0);
  el(focus).focus({ preventScroll: true });
}

function openBook(notes, edition, origin) {
  data = notes;
  book = edition;
  if (!adding) history = [];
  el("undo").disabled = !history.length;
  el("add").hidden = data.passages.length > 0;
  el("origin").textContent = origin;
  el("paste").value = "";
  el("pasteArea").hidden = true;
  el("pasteButton").setAttribute("aria-expanded", "false");
  el("output").value = "";
  el("proof").replaceChildren();
  results = [];
  el("search").value = "";
  el("results").replaceChildren();
  el("warning").textContent = "";
  el("cuts").replaceChildren();
  if (data.passages.length && !adding) {
    el("cuts").append(button("Across time", () => cut(data.passages)));
    for (const { term, hits } of data.topics) {
      const chip = button(term, () => cut(hits, term));
      const count = document.createElement("span");
      count.textContent = hits.length;
      chip.append(count);
      chip.setAttribute("aria-label", `Follow “${term}” through ${hits.length} passages`);
      el("cuts").append(chip);
    }
  }
  const firstBlank = book.pages.findIndex((p) => !tidy(p.text)) + 1;
  const replyPage = book.pages[active - 1] ? active : firstBlank || 1;
  showPage(adding ? replyPage : 0);
  adding = false;
  screen("studio", "pageHeading");
}

on("example", () =>
  openBook(sample, preview, "Example journal · Choose a word to remake the book."),
);
on("resume", () => screen("studio", "pageHeading"));
function chooseNotes(keepBook) {
  adding = keepBook;
  el("example").hidden = el("welcome").hidden = adding;
  el("reply").hidden = !adding;
  el("start").setAttribute("aria-labelledby", adding ? "reply" : "welcome");
  el("warning").textContent = "";
  el("dropHint").textContent = adding
    ? "Or drop Markdown or text files here. Only the passages you pick go into the book."
    : "Drop Markdown or text files here. Opening new notes replaces the current book. Keep a copy first.";
  screen("start", adding ? "reply" : "welcome");
}
on("new", () => chooseNotes(false));
on("add", () => chooseNotes(true));
on("pasteButton", () => {
  const area = el("pasteArea");
  area.hidden = !area.hidden;
  el("pasteButton").setAttribute("aria-expanded", String(!area.hidden));
  if (!area.hidden) el("paste").focus();
});
on("choose", () => el("files").click());
el("files").onchange = () => {
  const files = Array.from(el("files").files);
  el("files").value = "";
  if (files.length) void load(files);
};
on("make", () => void load([], el("paste").value));

function dragging(event) {
  return event.dataTransfer.types.includes("Files");
}
document.addEventListener("dragover", (event) => {
  if (!dragging(event)) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = el("start").hidden || reading ? "none" : "copy";
  document.body.classList.toggle("dragging", !el("start").hidden);
});
document.addEventListener("dragleave", (event) => {
  if (!event.relatedTarget) document.body.classList.remove("dragging");
});
document.addEventListener("drop", (event) => {
  if (!dragging(event)) return;
  event.preventDefault();
  document.body.classList.remove("dragging");
  if (!el("start").hidden) void load(Array.from(event.dataTransfer.files));
});

async function load(files, paste = "") {
  if (reading) return;
  reading = true;
  const controls = ["make", "choose", "pasteButton", "paste", "example", "resume"];
  for (const id of controls) el(id).disabled = true;
  el("warning").textContent = "";
  el("importStatus").textContent = "Reading notes…";
  try {
    const bad = files.find((file) => !/\.(md|markdown|txt)$/i.test(file.name));
    if (bad)
      throw Error(`${bad.name} isn’t a .md, .markdown or .txt file. Choose text files only.`);
    const bytes = files.reduce(
      (sum, file) => sum + file.size,
      new TextEncoder().encode(paste).length,
    );
    const maxBytes = 16 * 1024 * 1024;
    if (bytes > maxBytes) {
      throw Error(`Selected ${bytes} bytes. Choose up to ${maxBytes} bytes of notes at once.`);
    }
    const notes = paste ? [{ name: "Pasted text", text: paste }] : [];
    for (const file of files) {
      let text;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
        if (text.includes("\0")) throw Error();
      } catch {
        throw Error(`Couldn’t read ${file.name}. Choose UTF-8 text or paste the notes instead.`);
      }
      notes.push({ name: file.name, text });
    }
    const edition = notes.length === 1 && reopen(notes[0].text);
    if (
      !edition &&
      notes.length === 1 &&
      /^\s*\\?# [^\r\n]+\s+(?:\*|&#42;)Second Look · /.test(notes[0].text)
    ) {
      throw Error(
        "This looks like an incomplete book. Copy the full edition, or remove its Second Look line to read it as notes.",
      );
    }
    if (edition) {
      if (adding) throw Error("That’s another book. Choose notes to add to this one.");
      openBook(
        { passages: [], topics: [] },
        edition,
        "Reopened edition · The original notes stay with the maker.",
      );
      return;
    }
    const source = archive(notes);
    const n = source.passages.length;
    if (!n) throw Error("No passages found. Try notes with text below the headings.");
    if (adding) {
      openBook(
        source,
        book,
        "Your notes are ready. Pick a passage for this page or choose another.",
      );
      return;
    }
    const hint = source.topics.length
      ? "Choose a word to remake the book."
      : "Choose a page to edit.";
    openBook(source, firstEdition(source), `${n} passage${n === 1 ? "" : "s"} · ${hint}`);
  } catch (error) {
    el("warning").textContent = error.message;
  } finally {
    reading = false;
    el("importStatus").textContent = "";
    for (const id of controls) el(id).disabled = false;
  }
}

function change(patch, index = active, message = "") {
  history.push({ book, active });
  book = { ...book, ...patch };
  el("undo").disabled = false;
  showPage(index);
  el("announcement").textContent = message;
}

function cut(hits, term) {
  const pages = select(hits);
  const patch = { pages };
  if (term) patch.title = term;
  change(
    patch,
    1,
    `New selection from ${hits.length} passages. Undo to return to the previous book.`,
  );
}

on("undo", () => {
  const last = history.pop();
  book = last.book;
  el("undo").disabled = history.length === 0;
  showPage(last.active);
  el("announcement").textContent = "Undid the last change.";
});

function field(i) {
  if (i === 0) return "title";
  if (i === 7) return "dedication";
  return "text";
}
function content(i) {
  return field(i) === "text" ? book.pages[i - 1].text : book[field(i)];
}

const leaves = sheet.map((_, i) => {
  const tile = button("", () => showPage(i));
  el("pages").append(tile);
  return tile;
});

function draw() {
  const clipped = (text, max) => {
    const letters = chars(tidy(text));
    return letters.length > max ? letters.slice(0, max - 1).join("") + "…" : letters.join("");
  };
  const proof = {
    ...book,
    title: clipped(book.title, limits.title),
    dedication: clipped(book.dedication, limits.dedication),
    pages: book.pages.map((p) => ({ ...p, text: clipped(p.text, limits.text) })),
  };
  // Moving every ridge as the reader types is distracting. Update the
  // illustration once, when they leave the field.
  if (!typing) scenery = landscape(proof);
  leaves.forEach((tile, i) => {
    if (typing && i !== active) return;
    const page = proof.pages[i - 1];
    const date = page?.text && book.dates ? page.date : "";
    const text = page ? page.text : proof[field(i)];
    tile.replaceChildren(renderPage(proof, i, scenery));
    tile.classList.toggle("pair", Math.floor(active / 2) === Math.floor(i / 2));
    tile.setAttribute("aria-pressed", String(i === active));
    tile.setAttribute(
      "aria-label",
      [label(i), date, text || "Illustration"].filter(Boolean).join(", "),
    );
  });
  const count = chars(tidy(content(active))).length;
  const max = limits[field(active)];
  const problem = count > max || (active === 0 && !count);
  el("writing").setAttribute("aria-invalid", String(problem));
  el("count").classList.toggle("problem", problem);
  el("count").textContent =
    active === 0 && !count
      ? "Give your book a title."
      : `${count} / ${max} characters${count > max ? " · Shorten to fit" : ""}`;
  el("clear").disabled = !content(active) && !book.pages[active - 1]?.source;
}

function showPage(i) {
  active = i;
  typing = false;
  const page = book.pages[i - 1];
  const source = page?.source;
  el("inspector").hidden = false;
  el("picker").hidden = true;
  el("pageHeading").textContent = el("position").textContent = label(i);
  el("previous").disabled = i === 0;
  el("next").disabled = i === 7;
  el("caption").textContent = i === 0 ? "Book title" : i === 7 ? "Dedication" : "Passage";
  el("writing").value = content(i);
  el("writing").placeholder = page ? "Leave empty for a landscape." : "";
  el("writing").rows = page ? 5 : i === 0 ? 2 : 3;
  el("cover").hidden = i !== 0;
  el("inside").hidden = !page;
  el("dates").checked = book.dates;
  el("dates").parentElement.hidden = !book.pages.some((p) => p.date);
  el("inscribe").textContent = book.dedication ? "Edit dedication" : "Add a dedication";
  el("earlier").disabled = i === 1;
  el("later").disabled = i === 6;
  el("swap").hidden = !data.passages.length;
  el("source").textContent = source ? `${source.file} · line ${source.line}` : "";
  el("original").hidden = !source;
  el("original").open = false;
  el("original").querySelector("p").textContent = source?.text ?? "";
  for (const choice of el("ink").children) {
    choice.setAttribute("aria-pressed", String(choice.textContent === book.ink));
  }
  draw();
}

function replace(page, writing = false) {
  const pages = book.pages.slice();
  pages[active - 1] = page;
  if (writing) book = { ...book, pages };
  else change({ pages });
}

el("writing").oninput = (event) => {
  const value = event.target.value;
  if (!typing) {
    history.push({ book, active });
    el("undo").disabled = false;
    typing = true;
  }
  if (field(active) === "text") replace({ ...book.pages[active - 1], text: value }, true);
  else book = { ...book, [field(active)]: value };
  draw();
};
el("writing").onblur = () => {
  if (!typing) return;
  typing = false;
  draw();
};
for (const ink of inks) {
  const choice = button(ink, () => change({ ink }));
  const swatch = document.createElement("span");
  const [, light, sun, middle, dark] = palette[ink];
  swatch.style.background = `linear-gradient(115deg, ${light} 30%, ${sun} 30% 50%, ${middle} 50% 70%, ${dark} 70%)`;
  choice.prepend(swatch);
  el("ink").append(choice);
}
el("dates").onchange = () => change({ dates: el("dates").checked });
on("inscribe", () => {
  showPage(7);
  el("writing").focus();
});
on("previous", () => showPage(active - 1));
on("next", () => showPage(active + 1));
on("restore", () => replace(leaf(book.pages[active - 1].source)));
on("clear", () => replace(leaf()));

function move(step) {
  const pages = book.pages.slice();
  const i = active - 1;
  [pages[i], pages[i + step]] = [pages[i + step], pages[i]];
  change({ pages }, active + step, `Moved to page ${active + step}.`);
}
on("earlier", () => move(-1));
on("later", () => move(1));

let results = [];
function more() {
  const rows = el("results");
  for (const hit of results.slice(rows.childElementCount, rows.childElementCount + 20)) {
    const result = button(hit.text, () => {
      replace(leaf(hit));
      el("writing").focus();
    });
    const source = document.createElement("small");
    source.textContent = [hit.date, hit.file, `line ${hit.line}`].filter(Boolean).join(" · ");
    result.append(source);
    rows.append(result);
  }
  el("more").hidden = rows.childElementCount >= results.length;
}
function search() {
  results = find(data.passages, el("search").value);
  el("remix").hidden = !tidy(el("search").value) || results.length < 2;
  el("matches").textContent = results.length
    ? `Choose one for page ${active} · ${results.length} found`
    : "No passages found. Try another word or date.";
  el("results").replaceChildren();
  more();
}
on("swap", () => {
  el("picker").hidden = false;
  el("inspector").hidden = true;
  el("search").value = "";
  el("search").focus();
  search();
});
on("cancel", () => {
  showPage(active);
  el("swap").focus();
});
el("search").oninput = search;
on("more", more);
on("remix", () => {
  cut(results);
  el("pageHeading").focus();
});

const copyHint = el("copyStatus").textContent;
const printHint = el("printStatus").textContent;
on("finish", () => {
  const invalid = leaves.findIndex((_, i) => chars(tidy(content(i))).length > limits[field(i)]);
  if (!tidy(book.title) || invalid !== -1) {
    showPage(!tidy(book.title) ? 0 : invalid);
    el("writing").focus();
    return;
  }
  const panels = sheet.map((i) => {
    const panel = renderPage(book, i);
    panel.setAttribute("preserveAspectRatio", "none");
    return panel;
  });
  el("proof").replaceChildren(...panels);
  el("output").value = markdown(book);
  el("copyStatus").textContent = copyHint;
  el("printStatus").textContent = printHint;
  screen("handoff", "keepTitle");
});
on("edit", () => screen("studio", "pageHeading"));
on("copy", async () => {
  try {
    await copyText(el("output").value);
    el("copyStatus").textContent =
      "Copied. Paste into a page to keep it, or into Second Look to edit.";
  } catch {
    el("copyStatus").textContent = "Copy was unavailable. Copy the selected text below manually.";
    el("output").focus();
    el("output").select();
  }
});
on("print", async () => {
  try {
    // dohc otherwise sizes the print frame from the entire scrolling editor.
    await print({ height: Number(el("stock").value) });
    el("printStatus").textContent = printHint;
  } catch {
    el("printStatus").textContent = "Couldn’t open the printer. Try again or keep a Markdown copy.";
  }
});
