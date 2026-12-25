import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { atomicReplaceFile } from "../atomicReplaceFile";

/** What an app's tsconfig.json extends to get the types dohc-dev writes. */
export const TYPES_CONFIG = "./.dohc/types/tsconfig.json";

/** Where the installed package keeps its declarations, and npm keeps React's. */
export interface KitTypes {
  kit: string;
  react: string;
  reactDom: string;
}

function typesConfig({ kit, react, reactDom }: KitTypes) {
  const at = (folder: string, file: string) => join(folder, file).replaceAll("\\", "/");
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
      paths: {
        "dohc/*": [at(kit, "*.d.ts")],
        react: [at(react, "index.d.ts")],
        "react/*": [at(react, "*.d.ts")],
        "react-dom": [at(reactDom, "index.d.ts")],
        "react-dom/*": [at(reactDom, "*.d.ts")],
      },
    },
    // An app's own `include` replaces this one, so `files` holds what every app needs.
    files: [at(kit, "globals.d.ts")],
    include: ["../../**/*"],
  };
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
 * when the app's own tsconfig.json extends them.
 */
export async function writeAppTypes(folder: string, types: KitTypes): Promise<void> {
  const own = await readFile(join(folder, "tsconfig.json"), "utf8").catch(() => "");
  if (!own.includes(TYPES_CONFIG)) return;
  const into = join(folder, ".dohc", "types");
  await realFolder(dirname(into));
  await realFolder(into);
  const write = async (name: string, content: string) => {
    const file = join(into, name);
    if ((await readFile(file, "utf8").catch(() => null)) !== content)
      await atomicReplaceFile(file, (temporary) => writeFile(temporary, content, { flag: "wx" }));
  };
  // The settings name this computer's own copy of dohc-dev.
  await write(".gitignore", "*\n");
  await write("tsconfig.json", `${JSON.stringify(typesConfig(types), null, 2)}\n`);
}
