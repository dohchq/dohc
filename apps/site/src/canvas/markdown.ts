import { taskLine, tasks } from "./checklist.ts";
import type { Canvas, List, Lists } from "./content.ts";
import { PLANTS } from "./garden.ts";

function table({ fields, rows }: List) {
  const line = (cells: string[]) => `| ${cells.join(" | ")} |`;
  return [
    line(fields.map(({ name }) => name)),
    line(fields.map(() => "---")),
    ...rows.map((row) =>
      line(
        fields.map(({ money }, i) => {
          const value = row[i];
          if (typeof value === "boolean") return value ? "Yes" : "No";
          return (money ? "$" : "") + String(value ?? "").replaceAll("|", "\\|");
        }),
      ),
    ),
  ].join("\n");
}

/** A snapshot of just the open canvas. App widgets and different views of
 * one list share the same rows, including the sales book behind Print fair. */
export function canvasMarkdown(canvas: Canvas, lists: Lists, noteText: (id: string) => string) {
  const sections: string[] = [];
  const sources = new Set<string>();
  const add = (title: string, body: string) => {
    if (body.trim()) sections.push(`## ${title}\n\n${body.trimEnd()}`);
  };
  for (const widget of canvas.widgets) {
    if (widget.kind === "note") {
      let text = noteText(widget.id);
      if (widget.checklist === "lines") {
        const items = tasks(text).map(({ indent, done, label }) => indent + taskLine(done, label));
        text = items.length ? items.join("\n") + "\n" : "";
      }
      if (widget.checklist && canvas.widgets.length === 1) return text.trim() ? text : "";
      add(widget.title, text);
    }
    if (widget.list) sources.add(widget.list);
    if (widget.app === "trip-planner") sources.add("Guests");
    if (widget.app === "print-shelf" || widget.app === "catalogue") {
      sources.add("Stock");
      sources.add("Sales");
    }
    if (widget.kind === "web" && canvas.id === "garden") {
      const time = canvas.threads?.reminders?.answer;
      const plants = PLANTS.map(({ name, due }, i) => {
        const wet = canvas.watered?.includes(i) ?? false;
        return taskLine(wet, `${name} — ${wet ? "Watered today" : due}`);
      });
      if (time) plants.push("", `Daily reminder chosen in the demo — ${time}`);
      add("Watering", plants.join("\n"));
    }
  }
  for (const name of sources) {
    const list = lists[name]!;
    if (list.rows.length) add(name, table(list));
  }
  if (canvas.widgets.some((w) => w.kind === "room"))
    add("Room", canvas.room.map(({ who, text }) => `**${who}** ${text}`).join("\n\n"));
  return sections.length ? [`# ${canvas.name}`, ...sections].join("\n\n") + "\n" : "";
}
