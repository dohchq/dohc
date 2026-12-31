// A live canvas on the page. It starts from HTML the build rendered and keeps
// everything in memory until the visitor resets or reloads.

import {
  words,
  type Canvas,
  type ListView,
  type PaperStyle,
  type Seed,
  type Thread,
  type Widget,
  type WidgetKind,
} from "./content.ts";
import { fitCanvas } from "./fit.ts";
import {
  cellAt,
  lists,
  loadLists,
  onListChange,
  repaint,
  resetLists,
  sellPrint,
  step,
  undoSale,
} from "./store.ts";
import {
  arrowPath,
  askHtml,
  bodyHtml,
  composerHtml,
  esc,
  icon,
  messagesHtml,
  planeHtml,
  tabHtml,
  viewsOf,
  widgetHtml,
  type IconName,
} from "./view.ts";

const PAPERS: readonly PaperStyle[] = ["Paper", "Mint", "Dusk", "Lakeside"];
const viewName = (view: ListView) => view[0]!.toUpperCase() + view.slice(1);
const SVG = "http://www.w3.org/2000/svg";
const STEP = 19;

export function startCanvas(shell: HTMLElement, seed: Seed) {
  loadLists(seed.lists);
  let canvases: Canvas[] = structuredClone(seed.canvases);
  const stage = shell.querySelector<HTMLElement>(".cx-stage")!;
  const pop = shell.querySelector<HTMLElement>(".cx-pop")!;
  const toast = shell.querySelector<HTMLElement>(".cx-toast")!;
  const tabs = shell.querySelector<HTMLElement>(".cx-tabs")!;
  const foot = shell.querySelector<HTMLElement>(".cx-foot")!;
  const zoomOut = shell.querySelector<HTMLOutputElement>(".cx-zoom output")!;
  const planes = new Map<string, HTMLElement>();
  let open = canvases[0]!.id;
  let made = 0;
  let front = 1;
  let popOwner: HTMLElement | undefined;
  let toastTimer = 0;
  let script = 0;
  planes.set(open, stage.querySelector<HTMLElement>(".cx-plane")!);

  const canvas = () => canvases.find((c) => c.id === open)!;
  const plane = () => planes.get(open)!;
  const phone = () => matchMedia("(max-width: 720px)").matches;
  const cardOf = (target: Element) => target.closest<HTMLElement>(".cx-card");
  const widgetOf = (card: HTMLElement) =>
    canvas().widgets.find((w) => w.id === card.dataset.widget);

  // Camera -----------------------------------------------------------------

  const camera = () =>
    (plane().dataset.camera ?? "16 62 1").split(" ").map(Number) as [number, number, number];
  function look(x: number, y: number, zoom: number) {
    if (phone()) {
      const right = Math.max(phoneRight(), shell.clientWidth - 32);
      x = Math.min(16, Math.max(shell.clientWidth - right - 16, x));
      y = 62;
      zoom = 1;
    }
    plane().dataset.camera = [x, y, zoom].join(" ");
    plane().style.transform = `translate(${x}px, ${y}px) scale(${zoom})`;
    stage.style.setProperty("--cx", `${x}px`);
    stage.style.setProperty("--cy", `${y}px`);
    stage.style.setProperty("--cz", String(zoom));
    zoomOut.textContent = `${Math.round(zoom * 100)}%`;
  }
  function zoomBy(by: number, at = [shell.clientWidth / 2, shell.clientHeight / 2]) {
    const [x, y, zoom] = camera();
    const next = Math.min(2, Math.max(0.35, zoom * by));
    const [ax, ay] = at as [number, number];
    look(ax - ((ax - x) / zoom) * next, ay - ((ay - y) / zoom) * next, next);
  }
  function toWorld(event: PointerEvent): [number, number] {
    const [x, y, zoom] = camera();
    const box = shell.getBoundingClientRect();
    return [(event.clientX - box.left - x) / zoom, (event.clientY - box.top - y) / zoom];
  }

  /** Moves the camera to a control that is off screen. */
  function reveal(target: HTMLElement, card: HTMLElement) {
    const at = target.getBoundingClientRect();
    const box = shell.getBoundingClientRect();
    const across = at.left < box.left || at.right > box.right;
    if (!across && at.top >= box.top && at.bottom <= box.bottom) return;
    const [x, y, zoom] = camera();
    if (phone()) {
      // Start at the widget's edge, or further along when the control is past the screen.
      const start = 16 - boxOf(card)[0];
      look(start - Math.max(0, at.right - x + start - box.right + 16), y, zoom);
    } else
      look(
        x + (box.left + box.right - at.left - at.right) / 2,
        y + (box.top + box.bottom - at.top - at.bottom) / 2,
        zoom,
      );
  }

  // Widgets ----------------------------------------------------------------

  const DESKTOP = ["--x", "--y", "--w", "--h"];
  const PHONE = ["--px", "--py", "--pw", "--ph"];
  const names = () => (phone() ? PHONE : DESKTOP);
  const boxOf = (card: HTMLElement, from = names()) =>
    from.map((name) => Number(card.style.getPropertyValue(name))) as [
      number,
      number,
      number,
      number,
    ];
  const phoneRight = () =>
    Math.max(
      -22,
      ...[...plane().querySelectorAll<HTMLElement>(".cx-card")].map((card) => {
        const [x, , w] = boxOf(card, PHONE);
        return x + (phone() ? Math.max(w, card.offsetWidth) : w);
      }),
    );
  function place(card: HTMLElement, [x, y, w, h]: readonly [number, number, number, number]) {
    // A phone canvas only moves sideways, so a widget's title has to stay between its bars.
    if (phone()) {
      x = Math.max(0, x);
      y = Math.min(foot.offsetTop - 62 - 38, Math.max(0, y));
    }
    [x, y, w, h].forEach((n, i) => card.style.setProperty(names()[i]!, String(Math.round(n))));
    connect(plane());
  }
  /** The removed widget that Undo can bring back. */
  let removed: { card: HTMLElement; from: HTMLElement } | undefined;
  // Checklist drafts outlive their Undo toast, even across multiple removals.
  const hiddenLists = new Map<string, () => void>();
  const restore = document.createElement("button");
  restore.type = "button";
  restore.className = "cx-restore";
  restore.textContent = "Restore checklist";
  restore.addEventListener("click", () => hiddenLists.get(open)?.());
  function showRestore() {
    if (hiddenLists.has(open)) shell.querySelector(".cx-tools")!.before(restore);
    else restore.remove();
  }

  /** A phone swipe moves the canvas, not the widget, so a wider view needs a wider widget. */
  function widen(card: HTMLElement, by: number) {
    if (by <= 0) return;
    const [left, y, w, h] = boxOf(card);
    const cards = [...plane().querySelectorAll<HTMLElement>(".cx-card")];
    if (removed?.from === plane()) cards.push(removed.card);
    for (const other of cards) {
      const [x, ...rest] = boxOf(other);
      if (x > left) place(other, [x + by, ...rest]);
    }
    place(card, [left, y, w + by, h]);
  }
  function fitList(card: HTMLElement) {
    const body = card.querySelector<HTMLElement>(".cx-body")!;
    widen(card, body.scrollWidth - body.clientWidth);
  }
  function fitPhoneLists() {
    if (!phone()) return;
    for (const card of plane().querySelectorAll<HTMLElement>('[data-kind="list"]')) fitList(card);
  }
  /** Redraws a canvas's arrows. One with a missing end stays hidden until Undo brings it back. */
  function connect(on: Element) {
    for (const path of on.querySelectorAll<SVGPathElement>("path[data-from]")) {
      const [from, to] = [path.dataset.from, path.dataset.to].map((id) =>
        on.querySelector<HTMLElement>(`[data-widget="${id}"]`),
      );
      path.style.display = from && to ? "" : "none";
      if (from && to) path.setAttribute("d", arrowPath(boxOf(from, DESKTOP), boxOf(to, DESKTOP)));
    }
  }
  const raise = (card: HTMLElement) => (card.style.zIndex = String(++front));

  onListChange((names) => {
    for (const [id, element] of planes) {
      const owner = canvases.find((c) => c.id === id);
      for (const widget of owner?.widgets ?? []) {
        if (!widget.app && (!widget.list || !names.includes(widget.list))) continue;
        const body = element.querySelector(`[data-widget="${widget.id}"] .cx-body`);
        if (body) repaint(body, bodyHtml(widget, owner!, lists));
      }
    }
  });

  function hideToast(after: number) {
    clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => {
      if (!toast.contains(document.activeElement)) toast.replaceChildren();
    }, after);
  }
  toast.addEventListener("focusout", () => hideToast(3500));
  const undoing = () => toast.querySelector("button");
  function say(text: string, undo?: () => void) {
    toast.textContent = text;
    if (undo) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = words.undo;
      button.addEventListener("click", () => {
        undo();
        toast.replaceChildren();
      });
      toast.append(button);
    }
    hideToast(undo ? 9000 : 3500);
  }

  function addWidget(kind: WidgetKind, title: string, extra: Partial<Widget> = {}) {
    const [w, h] =
      extra.app === "print-shelf"
        ? [610, 482]
        : extra.app === "catalogue"
          ? [430, 482]
          : kind === "list"
            ? [500, 312]
            : kind === "room"
              ? [288, canvas().ask ? 460 : 300]
              : [270, 220];
    const [x, y, zoom] = camera();
    const shift = (made++ % 5) * 26;
    const widget: Widget = {
      id: `added-${made}`,
      kind,
      title,
      box: [
        (shell.clientWidth / 2 - x) / zoom - w / 2 + shift,
        (shell.clientHeight / 2 - y) / zoom - h / 2 + shift,
        w,
        h,
      ],
      phone: [
        phoneRight() + 22,
        0,
        kind === "room" || extra.app === "print-shelf" || extra.app === "catalogue" ? 272 : 300,
        kind === "note" || kind === "photo" ? 238 : 462,
      ],
      ...extra,
    };
    canvas().widgets.push(widget);
    plane().insertAdjacentHTML("beforeend", widgetHtml(widget, canvas(), lists));
    const card = plane().lastElementChild as HTMLElement;
    raise(card);
    latest(card);
    if (phone()) {
      if (kind === "list") fitList(card);
      look(16 - widget.phone[0], 62, 1);
    }
    say(words.added.replace("{name}", title));
    const first = card.querySelector<HTMLElement>(kind === "note" ? ".cx-note" : ".cx-grip");
    first?.focus({ preventScroll: true });
    return card;
  }

  function removeWidget(card: HTMLElement) {
    const widget = widgetOf(card);
    if (!widget) return;
    const home = canvas();
    const at = home.widgets.indexOf(widget);
    const next = card.nextElementSibling;
    const parent = card.parentElement!;
    home.widgets.splice(at, 1);
    card.remove();
    removed = { card, from: parent };
    connect(parent);
    const undo = () => {
      home.widgets.splice(at, 0, widget);
      parent.insertBefore(card, next?.parentElement === parent ? next : null);
      if (removed?.card === card) {
        removed = undefined;
        toast.replaceChildren();
      }
      if (widget.checklist) {
        hiddenLists.delete(home.id);
        showRestore();
      }
      connect(parent);
      if (open !== home.id) show(home.id);
      const body = card.querySelector(".cx-body");
      if (body && widget.kind !== "note") body.innerHTML = bodyHtml(widget, home, lists);
      latest(parent);
      const grip = card.querySelector<HTMLElement>(".cx-grip")!;
      grip.focus({ preventScroll: true });
      reveal(grip, card);
    };
    if (widget.checklist) {
      hiddenLists.set(home.id, undo);
      showRestore();
    }
    say(words.removed.replace("{name}", widget.title), undo);
    toast.querySelector("button")?.focus({ preventScroll: true });
  }

  // The agent --------------------------------------------------------------

  function drawAsk({ id, ask }: Canvas) {
    for (const card of planes.get(id)!.querySelectorAll<HTMLElement>(".cx-ask [data-place]"))
      repaint(card, askHtml(ask!, card.dataset.place!));
  }
  /** Outlines a widget for a moment, so a change the agent makes is easy to spot. */
  function mark(card: Element) {
    card.toggleAttribute("data-changed", true);
    setTimeout(() => card.removeAttribute("data-changed"), 2600);
  }
  /** Someone who is typing stays where they are, with nothing over what they type. */
  const typing = () => document.activeElement?.matches("input, .cx-note");
  /** Follows a script: no AI runs here. It makes the changes someone's own agent could. */
  function askAgent() {
    const home = canvas();
    const on = plane();
    const ask = home.ask!;
    if (ask.working || ask.said) return;
    const next = (wait: number, run: () => void) => (script = window.setTimeout(run, wait));
    ask.working = true;
    drawAsk(home);
    next(1000, () => {
      const cards = [...on.querySelectorAll(".cx-card")];
      const before = cards.map((card) => card.innerHTML);
      cellAt(ask.cell).set(ask.value);
      const changed = cards.filter((card, i) => card.innerHTML !== before[i]);
      changed.forEach(mark);
      // On a phone the list is off to the side.
      if (phone() && open === home.id && changed[0] && !typing()) {
        shell.toggleAttribute("data-gliding", true);
        look(16 - boxOf(changed[0] as HTMLElement)[0], 62, 1);
        setTimeout(() => shell.removeAttribute("data-gliding"), 700);
      }
      next(1200, () => {
        const note = on.querySelector(`[data-widget="${ask.note}"]`);
        if (note) {
          const page = note.querySelector(".cx-note")!;
          const items = page.querySelector("ul");
          (items ?? page).insertAdjacentHTML(
            "beforeend",
            items ? `<li>${esc(ask.line)}</li>` : `<p>${esc(ask.line)}</p>`,
          );
          const body = note.querySelector(".cx-body")!;
          if (!note.contains(document.activeElement)) body.scrollTop = body.scrollHeight;
          mark(note);
        }
        next(900, () => {
          ask.said = note ? ask.answer : ask.answerWithoutNote;
          drawAsk(home);
          if (phone() && open === home.id && !undoing() && !typing()) {
            say(ask.said);
            hideToast(7000);
          }
        });
      });
    });
  }

  // The coding agents -------------------------------------------------------

  const garden = () => canvases.find((c) => c.threads);
  const hint = shell.querySelector<HTMLElement>('[data-hint="garden"]');
  const announce = (text: string) => {
    shell.querySelector("[data-status]")!.textContent = text;
  };
  let turns: number[] = [];
  const later = (wait: number, run: () => void) => void turns.push(window.setTimeout(run, wait));

  /** Redraws the threads and the pages they are building. */
  function drawGarden() {
    const home = garden()!;
    const waits = Object.values(home.threads!).some(({ state }) => state === "asks");
    for (const widget of home.widgets) {
      if (widget.kind !== "thread" && widget.kind !== "web") continue;
      const body = planes.get(home.id)?.querySelector(`[data-widget="${widget.id}"] .cx-body`);
      const html = bodyHtml(widget, home, lists);
      if (body && body.innerHTML !== html) repaint(body, html);
    }
    if (!waits) tabs.querySelector(".cx-needs")?.remove();
    if (hint) hint.textContent = waits ? words.answerAgent : "Try the print fair";
  }
  /** Adds a message to a canvas's Room, without touching what someone is typing there. */
  function post(home: Canvas, who: string, text: string) {
    const time = new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    home.room.push({ who, text, time });
    const on = planes.get(home.id)!;
    for (const card of on.querySelectorAll<HTMLElement>('[data-kind="room"]')) {
      const place = `${home.id}-${card.dataset.widget}`;
      const focused = card.contains(document.activeElement);
      const list = card.querySelector("ul")!;
      list.innerHTML = messagesHtml(home, place);
      const draft = card.querySelector(".cx-draft");
      const talk = Object.values(home.threads ?? {}).find(({ by }) => by);
      if (draft && talk?.state !== "ready") draft.outerHTML = composerHtml(home, place);
      if (talk) card.querySelector<HTMLElement>(".cx-room")!.dataset.state = talk.state;
      // The button someone pressed is gone once they answer.
      if (focused && !card.contains(document.activeElement)) list.focus({ preventScroll: true });
    }
    latest(on);
  }
  /** Moves a thread's row in its list: 1 while it works, 2 once it's done. */
  function progress({ task }: Thread, at: 1 | 2) {
    if (!task) return;
    const cell = cellAt(task);
    cell.set(cell.field.options![at]!);
  }
  /** An agent finishes: the page changes, and so does its row in the list. */
  function finish(id: string, reply: string, keeps?: string) {
    const thread = garden()!.threads![id]!;
    thread.state = "done";
    if (thread.by) post(garden()!, thread.by, reply);
    else thread.reply = reply;
    drawGarden();
    progress(thread, 2);
    const pages = [
      ...(planes.get(garden()!.id)?.querySelectorAll<HTMLElement>('[data-kind="web"]') ?? []),
    ];
    for (const page of pages)
      if (!keeps || page.dataset.widget === keeps) mark(page);
      else page.toggleAttribute("data-dropped", true);
    announce(reply);
  }
  /** Fades everything but one widget, until someone answers it or goes elsewhere. */
  function spotlight(card?: HTMLElement) {
    for (const lit of stage.querySelectorAll("[data-spot]"))
      if (lit !== card) lit.removeAttribute("data-spot");
    card?.toggleAttribute("data-spot", true);
  }
  function answer(path: string) {
    spotlight();
    const [id, choice] = path.split("/") as [string, string];
    const thread = garden()!.threads![id]!;
    if (thread.state !== "asks" && thread.state !== "ready") return;
    const { label, reply, keeps } = thread.choices![Number(choice)]!;
    thread.state = "working";
    thread.answer = label;
    if (thread.by) post(garden()!, "You", label);
    else (thread.said ??= []).push(thread.question!);
    drawGarden();
    progress(thread, 1);
    later(1500, () => finish(id, reply, keeps));
  }
  /** Goes to the question that waits, from any canvas. */
  function needsYou() {
    const home = garden()!;
    if (open !== home.id) show(home.id);
    const find = () => plane().querySelector<HTMLElement>("[data-answer]");
    if (!find()) {
      // Someone removed the widget that asks.
      const asks = ({ kind, thread }: Widget) =>
        kind === "room" || (thread && home.threads![thread]!.state === "asks");
      const { widgets } = seed.canvases.find(({ id }) => id === home.id)!;
      const { kind, title, thread } = widgets.find(asks)!;
      addWidget(kind, title, { thread });
    }
    const choice = find()!;
    const card = cardOf(choice)!;
    const messages = choice.closest("ul");
    if (messages) {
      const { offsetTop, offsetHeight } = choice.parentElement!;
      messages.scrollTop =
        offsetTop + offsetHeight + 14 - messages.offsetTop - messages.clientHeight;
    }
    reveal(choice, card);
    choice.focus({ preventScroll: true });
    raise(card);
    spotlight(card);
  }
  /** Some agents finish by themselves, a while after someone reaches the canvas. */
  const carryOn = () => {
    for (const [id, { finally: last }] of Object.entries(garden()?.threads ?? {}))
      if (last) later(7000, () => finish(id, last));
  };
  if (garden()) {
    const arrival = new IntersectionObserver(
      ([entry]) => {
        if (!entry!.isIntersecting) return;
        arrival.disconnect();
        carryOn();
      },
      { threshold: 0.5 },
    );
    arrival.observe(shell);
  }

  // Canvases ---------------------------------------------------------------

  /** Opens each Room at its newest message. */
  function latest(on: Element) {
    for (const list of on.querySelectorAll('[data-kind="room"] ul'))
      list.scrollTop = list.scrollHeight;
  }

  function setPaper(paper: PaperStyle) {
    canvas().paper = paper;
    shell.dataset.paper = paper;
    tabs.querySelector(`[data-tab="${open}"] i`)?.setAttribute("data-swatch", paper);
  }

  function show(id: string) {
    closePop();
    plane().hidden = true;
    open = id;
    let next = planes.get(id);
    if (!next) {
      const holder = document.createElement("div");
      holder.innerHTML = planeHtml(canvas(), lists);
      next = holder.firstElementChild as HTMLElement;
      stage.prepend(next);
      planes.set(id, next);
    }
    next.hidden = false;
    // The open canvas comes first so fitCanvas finds it.
    if (stage.firstElementChild !== next) stage.prepend(next);
    shell.dataset.open = id;
    showRestore();
    setPaper(canvas().paper);

    for (const tab of tabs.querySelectorAll<HTMLElement>("[data-tab]"))
      if (tab.dataset.tab === id) {
        tab.setAttribute("aria-current", "true");
        const box = tab.getBoundingClientRect();
        const row = tabs.getBoundingClientRect();
        if (box.right > row.right || box.left < row.left)
          tabs.scrollLeft += box.left - row.left - 8;
      } else tab.removeAttribute("aria-current");
    fitPhoneLists();
    if (next.dataset.camera) look(...camera());
    else fitCanvas(shell);
    latest(next);
  }

  function addCanvas(next: Canvas) {
    canvases.push(next);
    tabs.insertAdjacentHTML("beforeend", tabHtml(next, false));
    show(next.id);
  }

  function newCanvas() {
    const id = `new-${++made}`;
    const count = canvases.filter((c) => c.id.startsWith("new-")).length;
    addCanvas({
      id,
      name: count ? `Canvas ${count + 1}` : "Canvas",
      paper: PAPERS[(count + 2) % 4]!,
      widgets: [],
      arrows: [],
      room: [],
    });
  }

  function reset() {
    const hasDraft =
      hiddenLists.size > 0 ||
      [...shell.querySelectorAll<HTMLTextAreaElement>(".cx-checklist textarea")].some(
        (input) => input.value !== "",
      );
    if (
      hasDraft &&
      !window.confirm(
        "Reset every demo canvas? Your checklists and edits here will be lost. Only files you’ve saved elsewhere will remain.",
      )
    )
      return;
    hiddenLists.clear();
    removed = undefined;
    closePop();
    clearTimeout(script);
    turns.forEach(clearTimeout);
    turns = [];
    canvases = structuredClone(seed.canvases);
    for (const element of planes.values()) element.remove();
    planes.clear();
    open = canvases[0]!.id;
    stage.insertAdjacentHTML("afterbegin", planeHtml(canvas(), lists));
    planes.set(open, stage.firstElementChild as HTMLElement);
    tabs.innerHTML = canvases.map((c, i) => tabHtml(c, i === 0)).join("");
    toast.replaceChildren();
    stopDrawing();
    show(open);
    const status = shell.querySelector("[data-status]");
    if (status) status.textContent = "";
    resetLists();
    if (garden()) {
      drawGarden();
      carryOn();
    }
  }

  // Popover ----------------------------------------------------------------

  function closePop(refocus = false) {
    if (pop.hidden) return;
    pop.hidden = true;
    popOwner?.setAttribute("aria-expanded", "false");
    if (refocus) popOwner?.focus({ preventScroll: true });
    popOwner = undefined;
  }
  function openPop(owner: HTMLElement, html: string, kind: string) {
    const same = popOwner === owner;
    closePop();
    if (same) return;
    popOwner = owner;
    owner.setAttribute("aria-expanded", "true");
    pop.innerHTML = html;
    pop.dataset.kind = kind;
    pop.hidden = false;
    const at = owner.getBoundingClientRect();
    const box = shell.getBoundingClientRect();
    const left = Math.max(10, Math.min(at.right - box.left, box.width - 10) - pop.offsetWidth);
    const below = at.bottom - box.top + 8;
    const top =
      below + pop.offsetHeight < box.height - 10
        ? below
        : Math.max(10, at.top - box.top - pop.offsetHeight - 10);
    pop.style.left = `${left}px`;
    pop.style.top = `${top}px`;
    pop.querySelector<HTMLElement>("button")?.focus({ preventScroll: true });
  }
  const option = (data: string, name: IconName, label: string, on = false) =>
    `<button type="button" ${data}${on ? ' aria-pressed="true"' : ""}>${icon(name)}${esc(label)}</button>`;

  function widgetMenu(owner: HTMLElement) {
    const widget = widgetOf(cardOf(owner)!);
    if (!widget) return;
    const can = widget.list ? viewsOf(lists[widget.list]!) : [];
    const views =
      can.length > 1
        ? `<p>View as</p>${can.map((view) => option(`data-view="${view}"`, view, viewName(view), (widget.view ?? "table") === view)).join("")}<hr>`
        : "";
    openPop(owner, `${views}${option("data-remove", "close", "Remove from canvas")}`, "menu");
  }

  /** What the Library offers: every list and app on the page, and a few blank ones. */
  function extras(): (Partial<Widget> & Pick<Widget, "kind" | "title">)[] {
    const apps = seed.canvases.flatMap((c) => c.widgets.filter((w) => w.kind === "app"));
    return [
      { kind: "note", title: "Note" },
      { kind: "room", title: "Room" },
      ...Object.entries(lists).flatMap(([title, list]) =>
        viewsOf(list).map((view) => ({ kind: "list" as const, title, list: title, view })),
      ),
      ...apps.map(({ kind, title, app, image, href }) => ({ kind, title, app, image, href })),
      {
        kind: "photo",
        title: "Cat",
        image: { src: "/library.png", alt: "A cat asleep by a book and a mug at the window" },
      },
    ];
  }
  function library(owner: HTMLElement) {
    const items = extras();
    const label = (name: string, view?: ListView) =>
      `<span>${esc(name)}${view ? `<small>${viewName(view)}</small>` : ""}</span>`;
    openPop(
      owner,
      `<p>${esc(words.library)}</p><div class="cx-library">${items
        .map(
          ({ kind, title, view }, i) =>
            `<button type="button" data-add="${i}"><i>${icon(view ?? (kind as IconName), 20)}</i>${label(title, view && viewsOf(lists[title]!).length > 1 ? view : undefined)}</button>`,
        )
        .join("")}</div>`,
      "library",
    );
  }

  function looks(owner: HTMLElement) {
    openPop(
      owner,
      `<p>Canvas style</p><div class="cx-looks">${PAPERS.map((paper) => `<button type="button" data-look="${paper}" aria-pressed="${canvas().paper === paper}"><i data-look-of="${paper}"></i>${paper}</button>`).join("")}</div>`,
      "looks",
    );
  }

  // Drawing ----------------------------------------------------------------

  const pen = shell.querySelector<HTMLElement>('[data-do="draw"]')!;
  const drawing = () => shell.hasAttribute("data-drawing");
  function stopDrawing() {
    shell.removeAttribute("data-drawing");
    pen.setAttribute("aria-pressed", "false");
  }
  function startStroke(down: PointerEvent) {
    const path = document.createElementNS(SVG, "path");
    path.setAttribute("class", "cx-stroke");
    const points = [toWorld(down)];
    plane().querySelector(".cx-ink")!.append(path);
    follow(
      down,
      (move) => {
        points.push(toWorld(move));
        path.setAttribute("d", smooth(points));
      },
      () => {
        if (points.length < 3) path.remove();
      },
    );
  }

  // Pointer ----------------------------------------------------------------

  function follow(down: PointerEvent, move: (e: PointerEvent) => void, end: () => void) {
    const stop = (event: PointerEvent) => {
      if (event.pointerId !== down.pointerId) return;
      removeEventListener("pointermove", onMove);
      removeEventListener("pointerup", stop);
      removeEventListener("pointercancel", stop);
      end();
    };
    const onMove = (event: PointerEvent) => {
      if (event.pointerId === down.pointerId) move(event);
    };
    addEventListener("pointermove", onMove);
    addEventListener("pointerup", stop);
    addEventListener("pointercancel", stop);
  }

  function startPan(down: PointerEvent) {
    const [x, y, zoom] = camera();
    shell.removeAttribute("data-gliding");
    shell.toggleAttribute("data-panning", true);
    follow(
      down,
      (move) => look(x + move.clientX - down.clientX, y + move.clientY - down.clientY, zoom),
      () => shell.removeAttribute("data-panning"),
    );
  }

  function startDrag(down: PointerEvent, card: HTMLElement, resize: boolean) {
    const [x, y, w, h] = boxOf(card);
    const zoom = camera()[2];
    raise(card);
    card.toggleAttribute("data-lift", true);
    follow(
      down,
      (move) => {
        const dx = (move.clientX - down.clientX) / zoom;
        const dy = (move.clientY - down.clientY) / zoom;
        place(
          card,
          resize ? [x, y, Math.max(200, w + dx), Math.max(130, h + dy)] : [x + dx, y + dy, w, h],
        );
      },
      () => card.removeAttribute("data-lift"),
    );
  }

  function startChip(down: PointerEvent, chip: HTMLElement) {
    const cell = cellAt(chip.dataset.chip!);
    const zoom = camera()[2];
    let column: HTMLElement | null | undefined;
    follow(
      down,
      (move) => {
        chip.toggleAttribute("data-lift", true);
        chip.style.translate = `${(move.clientX - down.clientX) / zoom}px ${(move.clientY - down.clientY) / zoom}px`;
        const under = document
          .elementsFromPoint(move.clientX, move.clientY)
          .map((el) => el.closest<HTMLElement>("[data-column]"))
          .find((el) => el && chip.closest(".cx-board")!.contains(el));
        if (under === column) return;
        column?.removeAttribute("data-over");
        column = under;
        column?.toggleAttribute("data-over", true);
      },
      () => {
        chip.removeAttribute("data-lift");
        chip.style.translate = "";
        column?.removeAttribute("data-over");
        if (column && column.dataset.column !== cell.value) cell.set(column.dataset.column!);
      },
    );
  }

  shell.addEventListener("pointerdown", (event) => {
    const target = event.target as Element;
    if (event.button !== 0) return;
    if (!pop.hidden && !pop.contains(target) && !popOwner?.contains(target)) closePop();
    // A mouse press opens a canvas at once. A finger may be about to slide the tabs.
    const tab = target.closest<HTMLElement>("[data-tab]")?.dataset.tab;
    if (tab && tab !== open && event.pointerType === "mouse") show(tab);
    if (!stage.contains(target)) return;
    if (drawing()) {
      event.preventDefault();
      startStroke(event);
      return;
    }
    const card = cardOf(target);
    const chip = target.closest<HTMLElement>("[data-chip]");
    if (chip) startChip(event, chip);
    else if (card && target.closest(".cx-grip")) startDrag(event, card, false);
    else if (card && target.closest(".cx-resize")) {
      event.preventDefault();
      startDrag(event, card, true);
    } else if (!card) startPan(event);
    else {
      raise(card);
      if (
        phone() &&
        event.pointerType !== "mouse" &&
        !target.closest("input:not([type=checkbox]),select,textarea,.cx-note:focus")
      )
        startPan(event);
    }
  });

  // A trackpad pinch or Ctrl with the wheel zooms. A plain scroll moves the page.
  shell.addEventListener(
    "wheel",
    (event) => {
      if (!event.ctrlKey || phone()) return;
      event.preventDefault();
      const box = shell.getBoundingClientRect();
      zoomBy(Math.exp(-event.deltaY / 240), [event.clientX - box.left, event.clientY - box.top]);
    },
    { passive: false },
  );

  // Clicks, keys and forms -------------------------------------------------

  // Tabbing to something off screen moves the camera to it. A press must not: the
  // canvas would move under the pointer before the click or drag finishes.
  let tabbing = false;
  addEventListener("keydown", (event) => (tabbing = event.key === "Tab"), true);
  addEventListener("pointerdown", () => (tabbing = false), true);
  shell.addEventListener("focusin", (event) => {
    const target = event.target as HTMLElement;
    const card = cardOf(target);
    if (!tabbing || !card) return;
    reveal(target, card);
    // A message could cover it. One with Undo has to stay.
    if (!undoing()) toast.replaceChildren();
  });

  const prompt = shell.querySelector<HTMLElement>(".fair-hint");

  if (prompt)
    onListChange((names) => {
      if (!names.includes("Stock")) return;
      const last = lists.Sales!.rows.find((r) => r[2] === "Sold");
      const remaining = Number(lists.Stock!.rows[0]![2]);
      prompt.toggleAttribute("data-shop", Boolean(last) || !remaining);

      if (last) {
        const receipt = document.createElement("span");
        receipt.textContent = `${last[0]} sold for $${last[1]}. `;
        prompt.replaceChildren(receipt, "See sale in Shop");
      } else {
        prompt.textContent = remaining
          ? remaining === 1
            ? "Sell the last ferry print"
            : "Sell a ferry print"
          : "Check stock in Shop";
      }
    });

  function sell(index: number) {
    const sale = sellPrint(index);
    if (sale)
      shell.querySelector("[data-status]")!.textContent =
        `${sale[0]} sold for $${sale[1]}. See the sale in Shop.`;
  }

  shell.addEventListener("click", (event) => {
    const button = (event.target as Element).closest<HTMLElement>("button");
    if (!button) return;
    const { tab, do: action, view, add, look: paper, cell, by } = button.dataset;
    if (tab) {
      // The press already opened it for a mouse.
      if (tab !== open) show(tab);
    } else if (button.dataset.hint === "garden") {
      if (garden()!.threads!.reminders!.state === "asks") needsYou();
      else {
        show("fair");
        tabs.querySelector<HTMLElement>('[data-tab="fair"]')!.focus({ preventScroll: true });
      }
    } else if (button.dataset.answer) answer(button.dataset.answer);
    else if (button.dataset.water) {
      const home = garden()!;
      const plant = Number(button.dataset.water);
      const wet = home.watered ?? [];
      home.watered = wet.includes(plant) ? wet.filter((p) => p !== plant) : [...wet, plant];
      drawGarden();
    } else if (button.classList.contains("fair-hint")) {
      if (button.hasAttribute("data-shop")) {
        show("shop");
        tabs.querySelector<HTMLElement>('[data-tab="shop"]')!.focus({ preventScroll: true });
      } else sell(0);
    } else if (button.dataset.sell !== undefined) sell(Number(button.dataset.sell));
    else if (button.hasAttribute("data-undo-sale")) {
      const sale = undoSale();
      if (sale) shell.querySelector("[data-status]")!.textContent = `${sale[0]} sale cancelled.`;
    } else if (cell) step(cell, Number(by));
    else if ("ask" in button.dataset) askAgent();
    else if ("more" in button.dataset) widgetMenu(button);
    else if (view) {
      const card = cardOf(popOwner!)!;
      const widget = widgetOf(card)!;
      widget.view = view as ListView;
      const body = card.querySelector<HTMLElement>(".cx-body")!;
      body.innerHTML = bodyHtml(widget, canvas(), lists);
      if (phone()) fitList(card);
      card.querySelector(".cx-grip svg")!.outerHTML = icon(widget.view);
      closePop(true);
    } else if ("remove" in button.dataset) {
      const card = cardOf(popOwner!)!;
      closePop();
      removeWidget(card);
    } else if (add) {
      closePop();
      const { kind, title, ...extra } = extras()[Number(add)]!;
      addWidget(kind, title, extra);
    } else if (paper) {
      setPaper(paper as PaperStyle);
      for (const each of pop.querySelectorAll("[data-look]"))
        each.setAttribute("aria-pressed", String(each === button));
    } else if (action === "new") newCanvas();
    else if (action === "needs") needsYou();
    else if (action === "add") library(button);
    else if (action === "look") looks(button);
    else if (action === "reset") reset();
    else if (action === "in") zoomBy(1.2);
    else if (action === "out") zoomBy(1 / 1.2);
    else if (action === "fit") fitCanvas(shell);
    else if (action === "draw") {
      const on = shell.toggleAttribute("data-drawing");
      button.setAttribute("aria-pressed", String(on));
    }
  });

  shell.addEventListener("change", (event) => {
    const control = event.target as HTMLInputElement | HTMLSelectElement;
    if (!control.dataset.cell) return;
    cellAt(control.dataset.cell).set(
      control instanceof HTMLInputElement ? control.checked : control.value,
    );
  });

  // A release page shows its note as someone types.
  shell.addEventListener("input", (event) => {
    const note = event.target as HTMLElement;
    const home = canvas();
    if (!home.lines || cardOf(note)?.dataset.widget !== "notes") return;
    home.lines = note.innerText.split("\n").filter((line) => line.trim());
    drawGarden();
  });

  shell.addEventListener("submit", (event) => {
    event.preventDefault();
    const form = event.target as HTMLElement;
    const input = form.querySelector("input")!;
    const text = input.value.trim();
    if (!text) return;
    post(canvas(), "You", text);
    input.value = "";
  });

  shell.addEventListener("keydown", (event) => {
    const target = event.target as HTMLElement;
    if (event.key === "Escape") {
      if (!pop.hidden) closePop(true);
      else if (drawing()) stopDrawing();
      return;
    }
    const move = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[
      event.key
    ];
    if (!move) return;
    const [dx, dy] = move as [number, number];
    const chip = target.closest<HTMLElement>("[data-chip]");
    if (chip && dx) {
      const cell = cellAt(chip.dataset.chip!);
      const options = cell.field.options!;
      const next = options[options.indexOf(String(cell.value)) + dx];
      if (next) {
        event.preventDefault();
        cell.set(next);
      }
    } else if (target.closest(".cx-grip")) {
      event.preventDefault();
      const card = cardOf(target)!;
      const [x, y, w, h] = boxOf(card);
      raise(card);
      place(
        card,
        event.altKey
          ? [x, y, Math.max(200, w + dx * STEP), Math.max(130, h + dy * STEP)]
          : [x + dx * STEP, y + dy * STEP, w, h],
      );
    }
  });

  document.addEventListener("pointerdown", (event) => {
    if (!shell.contains(event.target as Node)) closePop();
  });
  for (const sign of ["pointerdown", "focusin"])
    document.addEventListener(sign, ({ target }) => {
      if (!(target instanceof Element && target.closest("[data-spot]"))) spotlight();
    });

  // The first call fits again, in case the page loaded at another size, such as in a background tab.
  // It leaves alone what someone has already moved or opened.
  const loaded = plane().dataset.camera;
  let width = 0;
  new ResizeObserver(() => {
    const before = width;
    width = shell.clientWidth;
    // Scrolling any earlier would lay the page out an extra time while it loads.
    if (!before) latest(plane());
    if (before === width || (!before && plane().dataset.camera !== loaded)) return;
    if (before) {
      closePop();
      fitPhoneLists();
    }
    for (const element of planes.values()) delete element.dataset.camera;
    fitCanvas(shell);
  }).observe(shell);

  return {
    current: () => ({ canvas: canvas(), plane: plane(), lists }),
    emptyFile() {
      const field = plane().querySelector<HTMLElement>("textarea, .cx-note");
      field?.focus();
      if (!undoing())
        say(field ? "Type something to save first." : "Add a note or list to save a file.");
    },
    startList() {
      stopDrawing();
      show("mine");
      hiddenLists.get(open)?.();
      const card = plane().querySelector<HTMLElement>('[data-widget="checklist"]')!;
      raise(card);
      const input = card.querySelector("textarea")!;
      reveal(input, card);
      input.focus({ preventScroll: true });
    },
    openList(name: string, text: string) {
      // The filename is a label only. Even reopening the same file makes a
      // separate copy, so a draft or another version can stay beside it.
      const copy = structuredClone(seed.canvases.find((c) => c.id === "mine")!);
      copy.id = `file-${++made}`;
      copy.name = name;
      let number = 2;
      while (canvases.some((c) => c.name === copy.name)) copy.name = `${name} (${number++})`;
      copy.widgets[0]!.title = copy.name;
      copy.widgets[0]!.checklist = "markdown";
      stopDrawing();
      addCanvas(copy);
      const input = plane().querySelector("textarea")!;
      input.value = text;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      // Leave the phone keyboard closed so the first tap can tick an item.
      plane().querySelector<HTMLElement>(".cx-grip")!.focus({ preventScroll: true });
    },
  };
}

function smooth(points: readonly (readonly [number, number])[]): string {
  const f = (n: number) => n.toFixed(1);
  let d = `M${f(points[0]![0])} ${f(points[0]![1])}`;
  for (let i = 1; i < points.length - 1; i++) {
    const [x, y] = points[i]!;
    const [nx, ny] = points[i + 1]!;
    d += `Q${f(x)} ${f(y)} ${f((x + nx) / 2)} ${f((y + ny) / 2)}`;
  }
  return d;
}
