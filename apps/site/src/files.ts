import type { startCanvas } from "./canvas/canvas.ts";
import { connectChecklists, readChecklist } from "./canvas/checklist.ts";
import { canvasMarkdown } from "./canvas/markdown.ts";
import { isHandheld } from "./handheld.ts";

const markdown = "text/markdown";

// Some phones allow text sharing but reject .md attachments. Never replace
// the file with text under the same label, or download on a cancelled share.
export function shareOptions(name: string, text: string): ShareData | undefined {
  if (!navigator.share) return;
  try {
    const files = [new File([text], name, { type: markdown })];
    if (navigator.canShare?.({ files })) return { files };
  } catch {
    // File sharing can be blocked even when navigator.share is present.
  }
  return { text };
}

function filePreview(dialog: HTMLDialogElement) {
  const title = dialog.querySelector("h2")!;
  const preview = dialog.querySelector("textarea")!;
  const scope = dialog.querySelector(".file-scope")!;
  const download = dialog.querySelector("a")!;
  const share = dialog.querySelector<HTMLButtonElement>("[data-share]")!;
  const copy = dialog.querySelector<HTMLButtonElement>("[data-copy]")!;
  const status = dialog.querySelector('[role="status"]')!;
  let url: string | undefined;
  let data: ShareData | undefined;
  let fileBlocked = false;
  let revision = 0;

  function clear() {
    revision++;
    if (url) URL.revokeObjectURL(url);
    url = undefined;
    data = undefined;
    download.removeAttribute("href");
    download.download = "";
    title.textContent = "";
    preview.value = "";
    status.textContent = "";
  }
  function offer(options: ShareData | undefined) {
    data = options;
    share.hidden = !data;
    share.textContent = data?.files ? "Share file" : "Share text";
    download.classList.toggle("btn-primary", !data?.files);
    share.classList.toggle("btn-primary", !!data?.files);
  }
  dialog.querySelector("button[data-close]")!.addEventListener("click", () => dialog.close());
  dialog.addEventListener("close", () => {
    if (!dialog.open) clear();
  });
  share.addEventListener("click", async () => {
    if (!data) return;
    const current = revision;
    status.textContent = "";
    try {
      await navigator.share(data);
    } catch (error) {
      if (current !== revision) return;
      const reason = error && typeof error === "object" && "name" in error ? error.name : "";
      if (reason === "AbortError") {
        status.textContent = "Sharing cancelled.";
      } else if (data.files) {
        // Chrome can accept a File in canShare but refuse its type in share.
        // A different payload needs its own explicit tap.
        fileBlocked = reason === "NotAllowedError";
        offer({ text: preview.value });
        status.textContent = "Couldn’t share the .md file. You can share the text instead.";
      } else status.textContent = "Sharing didn’t work. Try downloading or copying instead.";
    }
  });
  copy.addEventListener("click", async () => {
    const current = revision;
    try {
      await navigator.clipboard.writeText(preview.value);
      if (current === revision) status.textContent = "Copied.";
    } catch {
      if (current !== revision) return;
      preview.focus();
      preview.select();
      status.textContent = "Use your device’s Copy command on the selected text.";
    }
  });

  return (name: string, text: string, details: string) => {
    clear();
    title.textContent = name;
    preview.value = text;
    preview.scrollTop = 0;
    scope.textContent = details;
    offer(fileBlocked ? { text } : shareOptions(name, text));
    download.download = name;
    try {
      url = URL.createObjectURL(new Blob([text], { type: markdown }));
      download.href = url;
    } catch {
      status.textContent = "This browser can’t make a download. Copy the text instead.";
    }
    download.hidden = !url;
    if (data?.files) download.before(share);
    else download.after(share);
    dialog.showModal();
  };
}

export function startFiles(shell: HTMLElement, demo: ReturnType<typeof startCanvas>) {
  const show = filePreview(document.querySelector<HTMLDialogElement>(".take-file")!);
  connectChecklists(shell);
  const phone = isHandheld();
  document.querySelector<HTMLElement>("[data-download-primary]")!.hidden = phone;
  const reveal = () =>
    document.querySelector("#demo")!.scrollIntoView({ block: "start", behavior: "instant" });
  const picker = document.querySelector<HTMLInputElement>("[data-list-file]")!;
  const open = document.querySelector<HTMLButtonElement>(".demo-foot [data-open-list]")!;
  const status = document.querySelector<HTMLElement>("[data-open-status]")!;
  const hint = "Open a .md file on a new canvas. Nothing is uploaded.";
  let request = 0;
  function cancelRead() {
    request++;
    status.textContent = hint;
  }
  open.hidden = false;
  status.textContent = hint;
  open.addEventListener("click", () => picker.click());
  shell.addEventListener("click", ({ target }) => {
    if (!(target instanceof Element)) return;
    if (target.closest("[data-do=reset]")) cancelRead();
    if (target.closest("[data-open-list]")) picker.click();
  });
  picker.addEventListener("change", async () => {
    const file = picker.files?.[0];
    if (!file) return;
    picker.value = "";
    const current = ++request;
    status.textContent = "Reading checklist…";
    const result = await readChecklist(file);
    if (current !== request) return;
    if ("error" in result) {
      status.textContent = result.error;
      status.scrollIntoView({ block: "nearest" });
      return;
    }
    status.textContent = hint;
    demo.openList(result.name, result.text);
    reveal();
  });

  for (const button of document.querySelectorAll<HTMLButtonElement>("[data-start-list]")) {
    button.hidden = !!button.closest(".hero") && !phone;
    button.addEventListener("click", () => {
      cancelRead();
      demo.startList();
      reveal();
    });
  }

  const save = document.createElement("button");
  save.type = "button";
  save.className = "cx-save";
  save.textContent = "Save file";
  save.title = "Save a Markdown file (Ctrl or ⌘ + S)";
  save.setAttribute("aria-keyshortcuts", "Control+s Meta+s");
  save.setAttribute("aria-haspopup", "dialog");
  shell.querySelector(".cx-brand")!.after(save);
  save.addEventListener("click", () => {
    const { canvas, plane, lists } = demo.current();
    const text = canvasMarkdown(canvas, lists, (id) => {
      const card = plane.querySelector(`[data-widget="${id}"]`)!;
      const note = card.querySelector<HTMLElement>(".cx-note");
      if (note) return note.innerText ?? note.textContent ?? "";
      return card.querySelector("textarea")!.value;
    });
    if (!text) return demo.emptyFile();
    show(
      `${canvas.name}.md`,
      text,
      canvas.widgets.length === 1 && canvas.widgets[0]?.checklist
        ? "To continue on any device, save a copy and choose “Open a checklist” below the demo."
        : "Only this canvas, including posted Room messages. Drafts, agent threads, pictures, drawings and layout stay here.",
    );
  });
  shell.addEventListener("keydown", (event) => {
    if (event.altKey || event.shiftKey || event.isComposing) return;
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
      event.preventDefault();
      save.click();
    }
  });

  const desk = document.querySelector<HTMLButtonElement>("[data-save-note]")!;
  desk.hidden = false;
  desk.addEventListener("click", () => {
    const note = document.querySelector<HTMLTextAreaElement>(".work-note textarea")!;
    if (!note.value.trim()) return note.focus();
    show("Launch notes.md", note.value, "Only the text of your launch notes is included.");
  });
}
