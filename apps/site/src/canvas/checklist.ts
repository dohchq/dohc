import { esc } from "./view.ts";

// Keep the textarea as the single source of truth. A list copied back from
// the file works too. Use line numbers so duplicate items tick independently.
export function tasks(text: string) {
  return text.split(/\r?\n/).flatMap((line, index) => {
    const item = line.trim().replace(/^[-*+•]\s+/, "");
    if (!item) return [];
    const mark = /^\[([xX ])\]\s+/.exec(item);
    return [{ index, done: !!mark && mark[1] !== " ", label: item.slice(mark?.[0].length ?? 0) }];
  });
}

export const taskLine = (done: boolean, label: string) => `- [${done ? "x" : " "}] ${label}`;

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
  shell.addEventListener("input", ({ target }) => {
    if (!(target instanceof HTMLTextAreaElement)) return;
    const card = target.closest<HTMLElement>(".cx-checklist");
    if (!card) return;
    const list = card.querySelector(".cx-tasks")!;
    const items = tasks(target.value);
    list.innerHTML = items
      .map(
        ({ index, done, label }) =>
          `<label><input type="checkbox" data-line="${index}"${done ? " checked" : ""}><span>${esc(label)}</span></label>`,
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
    lines[at] = taskLine(target.checked, target.labels![0]!.textContent!);
    input.value = lines.join("\n");
    progress(card);
  });
}
