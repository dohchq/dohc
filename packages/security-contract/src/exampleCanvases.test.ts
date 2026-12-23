import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseDatasetDefinition } from "./dataset";
import { generateDatasetOperations } from "./datasetOperations";
import { generateDatasetSchema } from "./datasetSchema";

const examples = fileURLToPath(new URL("../../../examples/", import.meta.url));
const read = (path: string) => readFileSync(join(examples, path), "utf8");

interface Widget {
  title: string;
  link: { path: string; tableId?: string };
  place: { view?: { kind: string; field?: string; sort?: { fieldId: string } } };
}
interface CanvasFile {
  lists: string[];
  widgets: Widget[];
}

const canvases = readdirSync(examples).filter((name) =>
  existsSync(join(examples, name, "canvas.json")),
);

describe.each(canvases)("the %s example canvas", (slug) => {
  const { lists, widgets } = JSON.parse(read(`${slug}/canvas.json`)) as CanvasFile;
  const datasets = new Map(
    lists.map((path) => [
      dirname(path),
      parseDatasetDefinition(JSON.parse(read(path)), { descriptorPath: path }),
    ]),
  );

  it("ships the schema and operations dohc makes for its lists", () => {
    const own = datasets.get(`${slug}/lists`)!;
    expect(read(`${slug}/lists/operations.js`)).toBe(generateDatasetOperations(own));
    expect(read(`${slug}/lists/schema.sql`).startsWith(generateDatasetSchema(own))).toBe(true);
  });

  it("places only pages, apps, tables and fields that are in the download", () => {
    for (const { title, link, place } of widgets) {
      expect(existsSync(join(examples, link.path)), link.path).toBe(true);
      if (!link.tableId) {
        // A folder dohc can open as an app has one of these.
        if (!link.path.endsWith(".md"))
          expect(existsSync(join(examples, link.path, "dohc.json")), link.path).toBe(true);
        continue;
      }
      const table = datasets.get(link.path)?.tables.find((entry) => entry.tableId === link.tableId);
      expect(table?.name).toBe(title);
      const fields = table!.fields.map((field) => field.fieldId);
      const { field, sort } = place.view!;
      for (const id of [field, sort?.fieldId]) if (id) expect(fields).toContain(id);
    }
  });
});
