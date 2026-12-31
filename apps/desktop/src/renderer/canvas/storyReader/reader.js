// Runs in the recipient's browser, including file://. All state is per tab.
(() => {
  const get = (id) => document.getElementById(id);
  const pages = [...document.querySelectorAll("article")];
  const book = document.querySelector("main");
  const start = Number(book.dataset.start);
  const contents = document.querySelector("dialog");
  const links = [...contents.querySelectorAll("a")];
  const names = links.map((link) => link.querySelector("bdi").textContent);
  const notes = [];
  const pictures = [];
  const pair = get("pair");
  const seam = get("seam");
  const draft = get("draft");
  const take = get("take");
  const path = [];
  let view;

  function action(nav, text, run) {
    const button = document.createElement("button");
    button.textContent = text;
    button.onclick = run;
    nav.append(button);
  }

  pages.forEach((page, index) => {
    (page.classList.contains("image") ? pictures : notes).push(index);
    const nav = page.querySelector("nav");
    if (!nav.children.length) action(nav, "Write back", write);
    const thumb = page.querySelector("img");
    if (thumb) {
      const preview = thumb.cloneNode();
      preview.alt = "";
      links[index].append(preview);
    }
  });

  function candidates(index) {
    const routes = [...pages[index].querySelectorAll("a")].map((a) => Number(a.hash.slice(2)));
    if (routes.length === 2 && routes[0] !== routes[1] && routes.every((i) => notes.includes(i))) {
      return routes;
    }
    return null;
  }

  function compare(group, index) {
    const from = Math.max(0, group.indexOf(index));
    const left = Math.min(from, group.length - 2);
    openPair([group[left], group[left + 1]]);
  }

  for (const i of notes) {
    const both = candidates(i);
    const nav = pages[i].querySelector("nav");
    if (both) action(nav, "Read both", () => openPair(both));
    else if (notes.length > 1) action(nav, "Read two notes", () => compare(notes, i));
  }
  if (pictures.length > 1) {
    for (const i of pictures) {
      action(pages[i].querySelector("nav"), "Compare pictures", () => compare(pictures, i));
    }
  }

  function options(id, group, current, exclude) {
    const items = group.map((i) => {
      const option = new Option(names[i], String(i), false, i === current);
      option.disabled = i === exclude;
      return option;
    });
    get(id).replaceChildren(...items);
  }

  function sweep() {
    const [a, b] = view.pair;
    view.split = seam.valueAsNumber;
    get("frame").style.setProperty("--split", view.split + "%");
    seam.setAttribute(
      "aria-valuetext",
      `${view.split}% ${names[a]}, ${100 - view.split}% ${names[b]}`,
    );
    get("center").hidden = view.difference || view.split === 50;
    get("guide").hidden = !get("center").hidden;
  }

  function picture(side, index) {
    const img = get(side === "left" ? "over" : "under");
    img.src = pages[index].querySelector("img").src;
    img.alt = names[index];
    const button = get("pick-" + side);
    const title = names[index].replace(/\s+/g, " ").trim() || "Untitled";
    const duplicate = names.indexOf(names[index]) !== names.lastIndexOf(names[index]);
    const label = duplicate ? `${title} (stop ${index + 1})` : title;
    button.querySelector("img").src = img.src;
    button.querySelector("bdi").textContent = label;
    button.setAttribute("aria-label", `Pick ${label} for your reply`);
    button.onclick = () => choose(label);
  }

  function pick() {
    const [a, b] = view.pair;
    const reading = notes.includes(a);
    const group = reading ? notes : pictures;
    options("left", group, a, b);
    options("right", group, b, a);
    get("pictures").hidden = reading;
    get("excerpt-hint").hidden = !reading;
    get("letters").hidden = !reading;
    pair.setAttribute("aria-label", `${names[a]} and ${names[b]}`);
    if (reading) {
      get("source").value = String(a);
      get("letters").replaceChildren(
        ...[a, b].map((i) => {
          const note = pages[i].querySelector(".prose").cloneNode(true);
          note.setAttribute("role", "region");
          note.setAttribute("aria-label", names[i]);
          return note;
        }),
      );
    } else {
      picture("left", a);
      picture("right", b);
      get("enlarge").hidden = view.full;
      get("frame").classList.toggle("difference", view.difference);
      get("difference").setAttribute("aria-pressed", String(view.difference));
      get("guide").textContent = view.difference ? "Black marks a match" : "Drag to compare";
      seam.hidden = view.difference;
      seam.value = String(view.split);
      sweep();
    }
  }

  function show(next, focus = true) {
    take.hidden = true;
    view = next;
    const page = pages[view.index];
    for (const p of pages) p.hidden = view.full || p !== page;
    links.forEach((link, i) => {
      if (i === view.index && !view.full) link.setAttribute("aria-current", "step");
      else link.removeAttribute("aria-current");
    });
    get("back").hidden = !path.length;
    document.body.classList.toggle("full", view.full);
    get("print").textContent = view.full ? "Print pair" : "Print story";
    get("source").value = String(notes.includes(view.index) ? view.index : notes[0]);
    pair.hidden = !view.pair;
    if (view.pair) {
      if (view.full) book.insertBefore(pair, get("answer"));
      else page.insertBefore(pair, page.querySelector("nav"));
      pick();
    }
    if (focus) {
      (view.full ? pair : page).focus({ preventScroll: true });
      window.scrollTo(0, 0);
    }
  }

  function turn(index, remember = true) {
    if (remember) path.push(view);
    // Two consecutive illustrations just after the opening note make a spread.
    const illustrated =
      index === start &&
      notes.includes(start) &&
      pictures.includes(start + 1) &&
      pictures.includes(start + 2);
    show(
      {
        index,
        pair: illustrated ? [start + 1, start + 2] : null,
        full: false,
        split: 50,
        difference: false,
      },
      remember,
    );
  }

  function openPair(selection) {
    if (contents.open) contents.close();
    path.push(view);
    show({ ...view, full: true, pair: selection, difference: false, split: 50 });
  }

  document.addEventListener("click", (event) => {
    const link = event.target.closest('a[href^="#s"]');
    if (!link) return;
    event.preventDefault();
    if (contents.open) contents.close();
    turn(Number(link.hash.slice(2)));
  });
  get("back").onclick = () => {
    if (path.length) show(path.pop());
  };
  get("again").onclick = () => {
    path.length = 0;
    turn(start, false);
    pages[start].focus();
    window.scrollTo(0, 0);
  };
  get("all").onclick = () => contents.showModal();
  get("close").onclick = () => contents.close();
  get("compare").hidden = pictures.length < 2;
  get("compare").onclick = () => compare(pictures, view.index);
  get("read").hidden = notes.length < 2;
  get("read").onclick = () => {
    const both = candidates(view.index);
    if (both) openPair(both);
    else compare(notes, view.index);
  };
  get("enlarge").onclick = () => {
    path.push(view);
    show({ ...view, full: true });
  };
  get("left").onchange = get("right").onchange = () => {
    view.pair = [Number(get("left").value), Number(get("right").value)];
    pick();
  };
  get("swap").onclick = () => {
    view.pair = [...view.pair].reverse();
    pick();
  };
  seam.oninput = sweep;
  get("center").onclick = () => {
    seam.value = "50";
    sweep();
    seam.focus();
  };
  get("difference").onclick = () => {
    view.difference = !view.difference;
    pick();
  };
  get("print").onclick = () => window.print();

  function write() {
    get("answer").hidden = false;
    draft.focus();
  }

  const status = get("answer").querySelector('[role="status"]');
  const confirm = get("confirm");
  const sign = get("sign");
  let confirmed = "";
  let offered = "";
  // The recipient may be offline and on someone else's computer. Keep the
  // reply in this tab, and ask the browser to warn before losing changes.
  window.addEventListener("beforeunload", (event) => {
    if (draft.value && draft.value !== confirmed) {
      event.preventDefault();
      event.returnValue = true;
    }
  });
  function changed() {
    offered = "";
    confirm.hidden = true;
    status.textContent = "";
    get("original").hidden = !notes.length || !!draft.value;
    get("save").disabled = !draft.value.trim();
  }

  // Track the line we inserted, never search for it in the reader's own words.
  let lastPick;
  let edit;
  // Native Undo can group many keystrokes and skip beforeinput. Remember the
  // position (or its absence) in recent drafts, including identical quotations.
  const drafts = [];
  let current = -1;
  function remember(value) {
    drafts.length = current + 1;
    drafts.push({ value, pick: lastPick });
    // Bound the extra in-tab memory even if the reader starts from a long note.
    let size = 0;
    for (let i = drafts.length - 1; i >= 0; i--) {
      size += drafts[i].value.length;
      if (size > 1024 * 1024 || drafts.length - i > 512) {
        drafts.splice(0, i + 1);
        break;
      }
    }
    current = drafts.length - 1;
  }
  draft.onbeforeinput = () => {
    edit = { from: draft.selectionStart, to: draft.selectionEnd, value: draft.value };
  };
  draft.oninput = ({ inputType }) => {
    const value = draft.value;
    if (inputType === "historyUndo" || inputType === "historyRedo") {
      const step = inputType === "historyUndo" ? -1 : 1;
      let index = current + step;
      while (drafts[index] && drafts[index].value !== value) index += step;
      if (drafts[index]) {
        current = index;
        lastPick = drafts[index].pick;
      } else {
        // A long comment can be one Undo. Keep the pick only if the text
        // through it or from it to the end stayed identical.
        const previous = edit?.value ?? drafts[current]?.value;
        lastPick = restoreLine(previous, value);
        current = -1;
        remember(value);
      }
    } else if (lastPick || drafts.length) {
      if (lastPick && edit) {
        const { start, text } = lastPick;
        // A pasted quote can replace a selection or fill in a deleted line.
        const selected = edit.from < edit.to && edit.to > start;
        const pasted = inputType === "insertFromPaste" || value.length - edit.value.length > 1;
        if (
          edit.from < start + text.length &&
          (selected || (pasted && !unchangedPick(edit.value, lastPick)))
        )
          lastPick = undefined;
        else if (edit.to <= start) {
          const shifted = start + value.length - edit.value.length;
          if (shifted >= 0 && value.startsWith(text, shifted)) lastPick = { start: shifted, text };
        }
      }
      if (lastPick && (value.length <= lastPick.start || value[lastPick.start] === "\n"))
        lastPick = undefined;
      remember(value);
    }
    edit = undefined;
    changed();
  };

  function restoreLine(previous, value) {
    if (!lastPick || !previous) return;
    const { start, text } = lastPick;
    if (!previous.startsWith(text, start)) return;
    if (value.startsWith(previous.slice(0, start + text.length)) && unchangedPick(value, lastPick))
      return lastPick;
    const shifted = { start: start + value.length - previous.length, text };
    if (
      shifted.start >= 0 &&
      value.endsWith(previous.slice(start)) &&
      unchangedPick(value, shifted)
    )
      return shifted;
  }

  // Setting the textarea ourselves starts a new native undo history.
  function wroteDraft() {
    current = -1;
    drafts.length = 0;
    if (lastPick) remember(draft.value);
    changed();
  }

  function unchangedPick(value, pick) {
    if (!pick) return false;
    const { start, text } = pick;
    const end = start + text.length;
    return (
      (start === 0 || value[start - 1] === "\n") &&
      value.slice(start, end) === text &&
      (end === value.length || value[end] === "\n")
    );
  }

  function choose(label) {
    const title = label.replace(/[\\`*_~[\]<>]/g, "\\$&");
    const text = `My pick is “${title}”.`;
    const value = draft.value;
    if (unchangedPick(value, lastPick)) {
      const { start } = lastPick;
      if (text !== lastPick.text) draft.setRangeText(text, start, start + lastPick.text.length);
      lastPick = { start, text };
    } else {
      const gap = value && !value.endsWith("\n\n") ? (value.endsWith("\n") ? "\n" : "\n\n") : "";
      lastPick = { start: value.length + gap.length, text };
      draft.value = value + gap + text;
    }
    if (value !== draft.value) wroteDraft();
    write();
    draft.setSelectionRange(draft.value.length, draft.value.length);
    draft.scrollTop = draft.scrollHeight;
  }

  sign.oninput = () => {
    // The optional name changes only the suggested filename. Even 60 four-byte
    // characters plus the prefix and extension fit in one 255-byte component.
    const clean = sign.value.replace(/[^\p{L}\p{M}\p{N}’'_-]+/gu, " ").trim();
    const name = [...clean].slice(0, 60).join("").trim();
    get("filename").textContent = name ? `Reply from ${name}.md` : "Reply.md";
    changed();
  };
  options("source", notes, notes[0]);
  get("write").onclick = write;
  // Only offer the text actually selected inside a single note. In particular
  // a selection in the draft itself must never become another excerpt.
  let excerpt = "";
  document.addEventListener("selectionchange", () => {
    const selection = document.getSelection();
    const note = selection?.anchorNode?.parentElement?.closest(".prose");
    excerpt = note?.contains(selection.focusNode) ? selection.toString().trim() : "";
    take.hidden = !excerpt;
  });
  take.onmousedown = (event) => event.preventDefault();
  take.onclick = () => {
    if (!excerpt) return;
    draft.value += (draft.value ? "\n\n" : "") + excerpt;
    document.getSelection().removeAllRanges();
    wroteDraft();
    write();
  };
  get("use").onclick = () => {
    if (draft.value) return;
    draft.value = pages[get("source").value].querySelector(".prose").dataset.source;
    wroteDraft();
    draft.focus();
  };
  get("save").onclick = () => {
    const text = draft.value;
    const file = new Blob([text], { type: "text/markdown;charset=utf-8" });
    const link = document.createElement("a");
    link.download = get("filename").textContent;
    try {
      link.href = URL.createObjectURL(file);
      setTimeout(() => URL.revokeObjectURL(link.href), 30000);
      link.click();
    } catch {
      status.textContent = "Couldn’t start a download. Copy your reply into a text file instead.";
      return;
    }
    // Browsers don't report whether the recipient canceled the save sheet.
    offered = text;
    confirm.hidden = false;
    status.textContent = "Check for the file before closing this tab. If it’s missing, save again.";
  };
  confirm.onclick = () => {
    if (!offered || offered !== draft.value) return;
    confirmed = offered;
    confirm.hidden = true;
    status.textContent = "Send the downloaded file back to the person who shared this story.";
    get("save").focus({ preventScroll: true });
  };

  changed();
  turn(start, false);
  document.querySelector("header nav").hidden = false;
  document.querySelector("footer").hidden = false;
})();
