import { esc } from "./view.ts";

const prefix = /^([ \t]*)([-*+•][ \t]+)?(?:\[([xX ])\](?:[ \t]+|$))?/;

// The textarea is the source of truth. Index by line so two identical tasks
// can be ticked independently, even among headings, notes and code samples.
export function tasks(text: string, markdown = false) {
  let fence = "";
  let base: number | undefined;
  return text.split(/\r?\n/).flatMap((line, index) => {
    if (markdown) {
      const block = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
      if (fence) {
        if (block?.[1].startsWith(fence) && !block[2].trim()) fence = "";
        return [];
      }
      if (block) {
        fence = block[1];
        return [];
      }
    }
    const [start, spaces, bullet, mark] = prefix.exec(line)!;
    if (markdown && (!bullet || !mark)) return [];
    const label = line.slice(start.length).trim();
    if (!label) return [];
    base ??= spaces.length;
    const indent = spaces.slice(markdown ? 0 : base);
    return [{ index, indent, done: mark === "x" || mark === "X", label }];
  });
}

export const taskLine = (done: boolean, label: string) => `- [${done ? "x" : " "}] ${label}`;

export function toggleTask(line: string, done: boolean) {
  const [start, spaces, bullet, mark] = prefix.exec(line)!;
  if (!mark) return spaces + taskLine(done, line.slice(start.length));
  const at = spaces.length + (bullet?.length ?? 0) + 1;
  return line.slice(0, at) + (done ? "x" : " ") + line.slice(at + 1);
}

// Bound both the read and the number of interactive rows built on a phone.
const maxBytes = 1024 * 1024;
const maxTasks = 10_000;

export async function readChecklist(
  file: File,
): Promise<{ name: string; text: string } | { error: string }> {
  const extension = /\.(md|markdown)$/i;
  if (!extension.test(file.name)) return { error: "Choose a Markdown checklist (.md)." };
  if (file.size > maxBytes)
    return { error: `This file is ${file.size} bytes. Choose one up to ${maxBytes} bytes.` };
  let text: string;
  try {
    const bytes = await file.arrayBuffer();
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/\r\n?/g, "\n");
  } catch {
    return { error: "Couldn’t read this file. Choose a UTF-8 Markdown file." };
  }
  if (text.includes("\0")) return { error: "Choose a UTF-8 Markdown file." };
  const count = tasks(text, true).length;
  if (!count) return { error: "Choose a checklist with lines like “- [ ] Pack a charger”." };
  if (count > maxTasks)
    return { error: `This file has ${count} tasks. Choose one with up to ${maxTasks} tasks.` };
  const name = file.name
    .replace(extension, "")
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, " ")
    .trim();
  return { name: name || "Checklist", text };
}

function progress(card: HTMLElement) {
  const count = card.querySelectorAll("input").length;
  const done = card.querySelectorAll("input:checked").length;
  const bar = card.querySelector("progress")!;
  bar.max = count || 1;
  bar.value = done;
  card.querySelector(".cx-progress span")!.textContent = count
    ? `${done} of ${count} done`
    : "Checklist";
}

export function connectChecklists(shell: HTMLElement) {
  shell.addEventListener("click", ({ target }) => {
    if (!(target instanceof Element && target.matches("[data-add-task]"))) return;
    const input = target.closest(".cx-checklist")!.querySelector("textarea")!;
    const end = input.value.length;
    const newline = end && !input.value.endsWith("\n") ? "\n" : "";
    input.setRangeText(newline + "- [ ] ", end, end, "end");
    input.focus({ preventScroll: true });
    input.scrollTop = input.scrollHeight;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });

  shell.addEventListener("input", ({ target }) => {
    if (!(target instanceof HTMLTextAreaElement)) return;
    const card = target.closest<HTMLElement>(".cx-checklist");
    if (!card) return;
    const list = card.querySelector(".cx-tasks")!;
    const items = tasks(target.value, card.hasAttribute("data-markdown"));
    list.innerHTML = items
      .map(
        ({ index, indent, done, label }) =>
          `<label${indent ? ' class="cx-nested"' : ""}><input type="checkbox" data-line="${index}"${done ? " checked" : ""}><span>${esc(label)}</span></label>`,
      )
      .join("");
    progress(card);
  });

  shell.addEventListener("change", ({ target }) => {
    if (!(target instanceof HTMLInputElement) || !target.hasAttribute("data-line")) return;
    const card = target.closest<HTMLElement>(".cx-checklist")!;
    const input = card.querySelector("textarea")!;
    const lines = input.value.split("\n");
    const at = Number(target.dataset.line);
    lines[at] = toggleTask(lines[at], target.checked);
    input.value = lines.join("\n");
    progress(card);
  });
}
