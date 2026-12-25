import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { atomicReplaceFile } from "../atomicReplaceFile";
import { BUILTIN_SPECIFIERS } from "../workspaces/closedAppBuiltins";
import { operationTypes, type AppCollection } from "./operationTypes";

/** What an app's tsconfig.json extends to get the types dohc-dev writes. */
export const TYPES_CONFIG = "./.dohc/types/tsconfig.json";
const OPERATIONS = "operations.d.ts";

/** Where the installed package keeps its declarations, and npm keeps React's. */
export type KitTypes = Readonly<Record<"dohc" | "react" | "react-dom", string>>;

function typesConfig(types: KitTypes) {
  const at = (specifier: string) => {
    const [name, file = "index"] = specifier.split("/") as [keyof KitTypes, string?];
    return join(types[name], `${file}.d.ts`).replaceAll("\\", "/");
  };
  return {
    compilerOptions: {
      target: "ES2023",
      module: "ESNext",
      moduleResolution: "Bundler",
      moduleDetection: "force",
      lib: ["ES2023", "DOM", "DOM.Iterable"],
      jsx: "react-jsx",
      strict: true,
      noEmit: true,
      isolatedModules: true,
      resolveJsonModule: true,
      skipLibCheck: true,
      types: [],
      paths: Object.fromEntries([...BUILTIN_SPECIFIERS.keys()].map((name) => [name, [at(name)]])),
    },
    // An app's own `include` replaces this one, so `files` holds what every app needs.
    files: [at("dohc/globals"), OPERATIONS],
    include: ["../../**/*"],
  };
}

/** What a tsconfig.json extends. Unlike JSON, it can hold comments and a comma after the last item. */
function extended(text: string): unknown[] {
  const keepStrings = (part: string) => (part.startsWith('"') ? part : "");
  const json = text
    .replace(/"(?:[^"\\]|\\.)*"|\/\/.*|\/\*[^]*?\*\//g, keepStrings)
    .replace(/"(?:[^"\\]|\\.)*"|,(?=\s*[}\]])/g, keepStrings);
  try {
    return [JSON.parse(json.trim())?.extends].flat();
  } catch {
    return [];
  }
}

/** Makes a folder there, unless one is there already. A link could lead out of the app. */
async function realFolder(path: string) {
  await mkdir(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
  if (!(await lstat(path)).isDirectory())
    throw new Error(
      `${path} is not a folder. Remove it, and dohc-dev writes the app's types there.`,
    );
}

/**
 * Writes the TypeScript settings that let an editor and tsc know React, `dohc/*` and the operation context,
 * when the app's own tsconfig.json extends them. A build passes the app's Collections, for what each operation
 * takes and answers. Until then those types stay as the last build left them.
 */
export async function writeAppTypes(
  folder: string,
  types: KitTypes,
  collections?: readonly AppCollection[],
): Promise<void> {
  const own = await readFile(join(folder, "tsconfig.json"), "utf8").catch(() => "");
  if (!extended(own).includes(TYPES_CONFIG)) return;
  const into = join(folder, ".dohc", "types");
  await realFolder(dirname(into));
  await realFolder(into);
  const read = (name: string) => readFile(join(into, name), "utf8").catch(() => null);
  const write = async (name: string, content: string) => {
    const file = join(into, name);
    if ((await read(name)) !== content)
      await atomicReplaceFile(file, (temporary) => writeFile(temporary, content, { flag: "wx" }));
  };
  // The settings name this computer's own copy of dohc-dev.
  await write(".gitignore", "*\n");
  await write("tsconfig.json", `${JSON.stringify(typesConfig(types), null, 2)}\n`);
  if (collections || (await read(OPERATIONS)) === null)
    await write(OPERATIONS, operationTypes(collections ?? []));
}
