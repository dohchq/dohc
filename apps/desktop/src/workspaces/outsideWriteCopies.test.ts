import { createHash } from "node:crypto";
import type { PathLike, StatOptions } from "node:fs";
import {
  appendFile,
  link,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rmdir,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openedLocalState } from "../testing/preparedLocalState";
import { createTestScratch } from "./testTemp";
import { outsideWriteCopies, OutsideWriteCopyError } from "./outsideWriteCopies";
import * as durableFiles from "../atomicReplaceFile";

vi.mock("node:fs/promises", { spy: true });
vi.mock("../atomicReplaceFile", { spy: true });
afterEach(() => {
  vi.resetAllMocks();
  vi.restoreAllMocks();
});

async function setup() {
  const recorded = new Map<string, string>();
  const isRecorded = async (path: string, sha256: string) => recorded.get(path) === sha256;
  const rootPath = await createTestScratch("outside-copy-");
  const workspace = { workspaceId: "outside-copy", rootPath };
  await openedLocalState(workspace);
  return { rootPath, workspace, recorded, isRecorded, copies: outsideWriteCopies(workspace) };
}
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

describe("materialization keeps outside bytes before replacement", () => {
  it.runIf(process.platform === "win32")(
    "never publishes a private pull through a hard link",
    async () => {
      const { rootPath, copies, isRecorded } = await setup();
      await writeFile(join(rootPath, "note.txt"), "only here");
      await link(join(rootPath, "note.txt"), join(rootPath, "other.txt"));
      const move = vi.fn(async () => {});
      await expect(
        copies.beforeWrite("note.txt", Buffer.from("incoming"), () => true, isRecorded, move, 1024),
      ).rejects.toThrow(/link/);
      expect(move).not.toHaveBeenCalled();
      expect(await copies.list()).toEqual([]);
      expect(await readFile(join(rootPath, "note.txt"), "utf8")).toBe("only here");
    },
  );

  it("keeps bytes with a different baseline and rediscovers the copy after restart", async () => {
    const { rootPath, workspace, copies, recorded, isRecorded } = await setup();
    await writeFile(join(rootPath, "n.md"), Buffer.from([65, 255, 0, 10]));
    recorded.set("n.md", hash("BASE"));
    await copies.beforeWrite("n.md", Buffer.from("OWNER-1"), () => true, isRecorded);
    const rows = await outsideWriteCopies(workspace).list();
    expect(rows).toEqual([["n.md", "n (kept copy).md", expect.any(String)]]);
    expect(await readFile(join(rootPath, rows[0]![1]))).toEqual(Buffer.from([65, 255, 0, 10]));
    expect(await readFile(join(rootPath, "n.md"))).toEqual(Buffer.from([65, 255, 0, 10]));
    await copies.beforeWrite("n.md", Buffer.from("OWNER-1"), () => true, isRecorded);
    expect(await copies.list()).toEqual(rows);
  });

  it.each([true, false])(
    "after an interrupted move only reports the original as a kept copy (moved: %s)",
    async (moved) => {
      const { rootPath, workspace, copies, isRecorded } = await setup();
      const film = join(rootPath, "film.mov");
      const copy = "film (kept copy).mov";
      await writeFile(film, "local");
      await expect(
        copies.beforeWrite(
          "film.mov",
          { sha256: hash("incoming") },
          () => true,
          isRecorded,
          async (_, name) => {
            const destination = join(rootPath, name);
            if (moved) {
              await rename(film, destination);
              await appendFile(destination, " edit");
            } else {
              await writeFile(destination, "unrelated");
            }
            throw new Error("no reply");
          },
        ),
      ).rejects.toThrow(/could not confirm the move of film\.mov[\s\S]+no reply/);
      for (const state of [outsideWriteCopies(workspace), copies, outsideWriteCopies(workspace)])
        expect(await state.list()).toEqual(moved ? [["film.mov", copy, expect.any(String)]] : []);
      expect(await readFile(join(rootPath, copy), "utf8")).toBe(moved ? "local edit" : "unrelated");
      if (!moved) expect(await readFile(film, "utf8")).toBe("local");
    },
  );

  it.each([true, false])(
    "keeps both notices for identical originals, interrupted=%s",
    async (interrupted) => {
      const { rootPath, workspace, copies, isRecorded } = await setup();
      const film = join(rootPath, "film.mov");
      const first = "film (kept copy).mov";
      const second = "film (kept copy 2).mov";
      for (const copy of [first, second]) {
        await writeFile(film, "local");
        const move = copies.beforeWrite(
          "film.mov",
          { sha256: hash("incoming") },
          () => true,
          isRecorded,
          async (_, name) => {
            expect(name).toBe(copy);
            await rename(film, join(rootPath, name));
            if (interrupted && copy === second) throw new Error("no reply");
          },
        );
        if (interrupted && copy === second) await expect(move).rejects.toThrow("no reply");
        else await move;
      }
      await appendFile(join(rootPath, first), " edit");
      const rows = await copies.list();
      expect(rows.map(([, copy]) => copy).sort()).toEqual([first, second].sort());
      const reopened = outsideWriteCopies(workspace);
      expect(await reopened.list()).toEqual(expect.arrayContaining(rows));
      await unlink(join(rootPath, second));
      const remaining = rows.filter(([, copy]) => copy === first);
      expect(await reopened.list()).toEqual(remaining);
      expect(await outsideWriteCopies(workspace).list()).toEqual(remaining);
      expect(await readdir(join(rootPath, ".dohc/local/outside-write-copies"))).toHaveLength(1);
    },
  );

  it("protects a possible move interrupted between rename and identity verification", async () => {
    const { rootPath, workspace, copies, isRecorded } = await setup();
    const film = join(rootPath, "film.mov");
    const other = join(rootPath, "other.mov");
    const kept = "film (kept copy).mov";
    await writeFile(film, "local");
    await writeFile(other, "local");
    const original = await lstat(film, { bigint: true });
    const editor = await open(other, "a");
    try {
      await expect(
        copies.beforeWrite(
          "film.mov",
          { sha256: hash("incoming") },
          () => true,
          isRecorded,
          async (_, name, identity) => {
            expect(identity).toBe(`${original.dev}:${original.ino}`);
            await rename(other, film);
            await rename(film, join(rootPath, name));
            throw new Error("no reply");
          },
        ),
      ).rejects.toThrow("no reply");
      const restarted = outsideWriteCopies(workspace);
      // It might also have been an unrelated file. Do not claim it.
      expect(await restarted.list()).toEqual([]);
      await expect(
        restarted.beforeWrite(
          kept,
          Buffer.from("next"),
          () => true,
          async () => true,
        ),
      ).rejects.toThrow("Move");
      await editor.write(" edit");
      expect(await readFile(join(rootPath, kept), "utf8")).toBe("local edit");
      await rename(join(rootPath, kept), other);
      await expect(
        restarted.beforeWrite(kept, Buffer.from("next"), () => true, isRecorded),
      ).resolves.toMatchObject({ diskSha256: null });
    } finally {
      await editor.close();
    }
  });

  it("recovers the same notice if a later arrival moves an original again", async () => {
    const { rootPath, workspace, copies, isRecorded } = await setup();
    const first = "film (kept copy).mov";
    const second = "film (kept copy 2).mov";
    await writeFile(join(rootPath, "film.mov"), "local");
    await copies.beforeWrite(
      "film.mov",
      { sha256: hash("incoming") },
      () => true,
      isRecorded,
      async (_, name) => rename(join(rootPath, "film.mov"), join(rootPath, name)),
    );
    const id = (await copies.list())[0]![2];
    const reopened = outsideWriteCopies(workspace);
    await expect(
      reopened.beforeWrite(
        first,
        Buffer.from("other"),
        () => true,
        async () => true,
        async (_, name) => {
          await rename(join(rootPath, first), join(rootPath, name));
          await writeFile(join(rootPath, first), "other");
          throw new Error("no reply");
        },
      ),
    ).rejects.toThrow("no reply");
    const recovered = outsideWriteCopies(workspace);
    expect(await recovered.list()).toEqual([["film.mov", second, id]]);
    await expect(recovered.beforeWrite(second, null, () => true, isRecorded)).rejects.toThrow(
      "Move the kept copy",
    );
    expect(await readFile(join(rootPath, second), "utf8")).toBe("local");
  });

  it("keeps each hard link's notice with its own directory entry", async () => {
    const { rootPath, workspace, copies, isRecorded } = await setup();
    const file = (name: string) => join(rootPath, name);
    await writeFile(file("a.mov"), "local");
    await link(file("a.mov"), file("b.mov"));
    const arrive = (path: string, incoming: Uint8Array | { sha256: string }) =>
      copies.beforeWrite(
        path,
        incoming,
        () => true,
        isRecorded,
        async (_, name) => {
          await rename(file(path), file(name));
          await writeFile(file(path), "incoming");
        },
      );
    for (const path of ["a.mov", "b.mov"]) await arrive(path, { sha256: hash("incoming") });
    const before = await copies.list();
    // An unrelated third link has no notice even when it looks like a kept name.
    const third = "c (kept copy).mov";
    await link(file("b (kept copy).mov"), file(third));
    await expect(
      copies.beforeWrite(
        third,
        null,
        () => true,
        async () => true,
      ),
    ).resolves.toMatchObject({ kept: false, useHead: true });
    const second = "b (kept copy).mov";
    await arrive(
      process.platform === "win32" ? second.toUpperCase() : second,
      Buffer.from("incoming"),
    );
    const after = await outsideWriteCopies(workspace).list();
    expect(after).toHaveLength(2);
    expect(after).toEqual(
      expect.arrayContaining([
        ["a.mov", "a (kept copy).mov", before.find(([path]) => path === "a.mov")![2]],
        ["b.mov", "b (kept copy 2).mov", before.find(([path]) => path === "b.mov")![2]],
      ]),
    );
    for (const [, name] of after) expect(await readFile(file(name), "utf8")).toBe("local");
  });

  it.each([true, false])(
    "keeps the notice at the source if a hard link takes the destination, first move=%s",
    async (first) => {
      const { rootPath, copies, workspace, isRecorded } = await setup();
      const file = (name: string) => join(rootPath, name);
      await writeFile(file("a.mov"), "local");
      const incoming = { sha256: hash("other") };
      if (!first)
        await copies.beforeWrite(
          "a.mov",
          incoming,
          () => true,
          isRecorded,
          async (_, name) => rename(file("a.mov"), file(name)),
        );
      const before = await copies.list();
      const path = first ? "a.mov" : "a (kept copy).mov";
      let competitor = "";
      await expect(
        copies.beforeWrite(
          path,
          incoming,
          () => true,
          isRecorded,
          async (_, name) => {
            competitor = file(name);
            await link(file(path), competitor);
            throw new Error("name taken");
          },
        ),
      ).rejects.toThrow("name taken");
      const reopened = outsideWriteCopies(workspace);
      expect(await reopened.list()).toEqual(before);
      await unlink(competitor);
      expect(await reopened.list()).toEqual(before);
      if (!first)
        await expect(
          reopened.beforeWrite(path, Buffer.from("local"), () => true, isRecorded),
        ).resolves.toMatchObject({ unchanged: true });
    },
  );

  it("keeps a new notice when another interrupted move becomes readable again", async () => {
    const { rootPath, copies, isRecorded } = await setup();
    const file = (name: string) => join(rootPath, name);
    async function arrive(path: string) {
      await writeFile(file(path), "local");
      return copies.beforeWrite(
        path,
        { sha256: hash("other") },
        () => true,
        isRecorded,
        async (_, name) => {
          await rename(file(path), file(name));
          if (path === "first.mov") throw new Error("lost reply");
        },
      );
    }
    await expect(arrive("first.mov")).rejects.toThrow("lost reply");
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const first = join(await actual.realpath(rootPath), "first (kept copy).mov");
    let failed = false;
    vi.mocked(lstat).mockImplementation((async (path: PathLike, options?: StatOptions) => {
      if (!failed && path === first) {
        failed = true;
        throw Object.assign(new Error("busy"), { code: "EACCES" });
      }
      return actual.lstat(path, options);
    }) as typeof lstat);
    await arrive("second.mov");
    expect(failed).toBe(true);
    expect(await copies.list()).toHaveLength(2);
    await expect(
      copies.beforeWrite("second (kept copy).mov", Buffer.from("local"), () => true, isRecorded),
    ).resolves.toMatchObject({ unchanged: true });
  });

  async function movedForSwitch() {
    const state = await setup();
    const { rootPath, copies, isRecorded } = state;
    const file = (name: string) => join(rootPath, name);
    const kept = "A (kept copy).mov";
    await writeFile(file("A.mov"), "local");
    await copies.beforeWrite(
      "A.mov",
      { sha256: hash("incoming") },
      () => true,
      isRecorded,
      async (_, name) => rename(file("A.mov"), file(name)),
    );
    const original = await copies.list();
    const targets = async () => [
      { path: kept, sha256: hash("target") },
      { path: kept.toLowerCase(), sha256: hash("other") },
    ];
    // Match the engine's stamp on the exact target, even when the version
    // also contains another file whose name differs only in case.
    async function place(beforeRename?: () => Promise<void>) {
      const dir = file(".dohc/local/outside-write-copies");
      const prefix = join(dir, `switch-${hash(kept)}.${original[0]![2]}`);
      const staged = file("save");
      await writeFile(staged, "target");
      const entry = await lstat(staged, { bigint: true });
      await rename(prefix + ".json", `${prefix}.${hash("target")}.${entry.dev}.${entry.ino}.json`);
      await beforeRename?.();
      await rename(staged, file(kept));
    }
    return { ...state, kept, file, targets, original, place };
  }

  it.each(["switched", "refused", "edited"])(
    "recovers a version switch after losing its reply and a read failure, %s",
    async (outcome) => {
      const { rootPath, workspace, copies, file, kept, original, targets, place } =
        await movedForSwitch();
      const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
      const target = join(await actual.realpath(rootPath), kept);
      await expect(
        copies.switchVersion(
          targets,
          async () => {
            if (outcome === "switched") await place();
            else {
              await writeFile(file("save"), outcome === "edited" ? "other" : "target");
              await rename(file("save"), file(kept));
            }
            vi.mocked(lstat).mockImplementation((async (path: PathLike, options?: StatOptions) => {
              if (path === target) throw Object.assign(new Error("busy"), { code: "EACCES" });
              return actual.lstat(path, options);
            }) as typeof lstat);
            throw new Error("lost reply");
          },
          (error) => {
            throw error;
          },
        ),
      ).rejects.toThrow("lost reply");
      const report = vi.fn();
      expect(await copies.list(report)).toEqual([]);
      expect(report).toHaveBeenCalledTimes(1);
      vi.mocked(lstat).mockRestore();
      expect(await outsideWriteCopies(workspace).list()).toEqual(
        outcome === "switched" ? [] : original,
      );
    },
  );

  it("keeps protecting an identical editor save when a successful switch skips placement", async () => {
    const { copies, file, kept, original } = await movedForSwitch();
    await writeFile(file("editor"), "local");
    const writer = await open(file("editor"), "a");
    try {
      await copies.switchVersion(
        async () => [{ path: kept, sha256: hash("local") }],
        () => rename(file("editor"), file(kept)),
        vi.fn(),
      );
      expect(await copies.list()).toEqual(original);
      await expect(
        copies.beforeWrite(
          kept,
          null,
          () => true,
          async () => true,
        ),
      ).rejects.toThrow("Move the kept copy");
      await writer.write(" edit");
      expect(await readFile(file(kept), "utf8")).toBe("local edit");
    } finally {
      await writer.close();
    }
  });

  it("checks every folded spelling when the kept name has no exact match", async () => {
    const { rootPath, file, kept, copies, original } = await movedForSwitch();
    const alias = kept.toLowerCase();
    const fullWidth = kept.replace("A", "Ａ");
    await writeFile(file(fullWidth), "other");
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const root = await actual.realpath(rootPath);
    // Model NTFS on a case-sensitive test disk too.
    vi.mocked(lstat).mockImplementation((async (path: PathLike, options?: StatOptions) =>
      actual.lstat(path === join(root, alias) ? file(kept) : path, options)) as typeof lstat);
    await copies.switchVersion(
      async () => [
        { path: alias, sha256: hash("target") },
        { path: fullWidth, sha256: hash("other") },
      ],
      async () => {
        const notices = await readdir(file(".dohc/local/outside-write-copies"));
        expect(notices).toContain(`switch-${hash(alias)}.${original[0]![2]}.json`);
      },
      vi.fn(),
    );
    expect(await copies.list()).toEqual(original);
  });

  it("retires a notice on delayed engine replay after an unwritten switch", async () => {
    const { copies, workspace, original, targets, place } = await movedForSwitch();
    await expect(
      copies.switchVersion(
        targets,
        async () => {
          throw new Error("unwritten");
        },
        vi.fn(),
      ),
    ).rejects.toThrow("unwritten");
    expect(await copies.list()).toEqual(original);
    await place(async () => {
      expect(await copies.list()).toEqual(original);
    });
    expect(await copies.list()).toEqual([]);
    expect(await outsideWriteCopies(workspace).list()).toEqual([]);
  });

  it("stops a switch if the notice cannot be staged and allows retry", async () => {
    const { copies, original, targets, place } = await movedForSwitch();
    vi.mocked(rename).mockRejectedValueOnce(Object.assign(new Error("busy"), { code: "EACCES" }));
    const change = vi.fn(place);
    await expect(copies.switchVersion(targets, change, vi.fn())).rejects.toThrow("busy");
    expect(change).not.toHaveBeenCalled();
    expect(await copies.list()).toEqual(original);
    await copies.switchVersion(targets, change, vi.fn());
    expect(await copies.list()).toEqual([]);
  });

  it("an uncertain move only blocks its own entry, even beside a hard link", async () => {
    const { rootPath, copies, isRecorded } = await setup();
    const file = (name: string) => join(rootPath, name);
    const leaf = "a (kept copy).mov";
    const kept = "Dir/" + leaf;
    const twin = "Ｄir/" + leaf;
    await mkdir(file("Dir"));
    await mkdir(file("Ｄir"));
    await writeFile(file("Dir/a.mov"), "local");
    await expect(
      copies.beforeWrite(
        "Dir/a.mov",
        { sha256: hash("incoming") },
        () => true,
        isRecorded,
        async (_, name) => {
          await writeFile(file("Dir/" + name), "competing");
          throw new Error("lost reply");
        },
      ),
    ).rejects.toThrow("lost reply");
    await link(file(kept), file(twin));
    const change = vi.fn(async () => {
      await writeFile(file("replacement"), "other");
      await rename(file("replacement"), file(twin));
    });
    await copies.switchVersion(
      async () => [{ path: twin, sha256: hash("other") }],
      change,
      vi.fn(),
    );
    expect(change).toHaveBeenCalledOnce();
    expect(await readFile(file(kept), "utf8")).toBe("competing");
    expect(await readFile(file(twin), "utf8")).toBe("other");
  });

  it("rechecks a competing destination before a switch reuses its name", async () => {
    const { rootPath, copies, workspace, isRecorded } = await setup();
    const file = (name: string) => join(rootPath, name);
    const kept = "a (kept copy).mov";
    await writeFile(file("a.mov"), "local");
    await expect(
      copies.beforeWrite(
        "a.mov",
        { sha256: hash("incoming") },
        () => true,
        isRecorded,
        async (_, name) => {
          await writeFile(file(name), "competing");
          throw new Error("lost reply");
        },
      ),
    ).rejects.toThrow("lost reply");
    expect(await copies.list()).toEqual([]);
    const change = vi.fn(() => writeFile(file(kept), "target"));
    // On a folding disk the exact entry can be skipped while another
    // spelling in the same version is scheduled for replacement.
    const alias = "A (kept copy).mov";
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const root = await actual.realpath(rootPath);
    vi.mocked(lstat).mockImplementation((async (path: PathLike, options?: StatOptions) =>
      actual.lstat(path === join(root, alias) ? file(kept) : path, options)) as typeof lstat);
    const targets = async () => [
      { path: kept, sha256: hash("competing") },
      { path: alias, sha256: hash("target") },
    ];
    await expect(copies.switchVersion(targets, change, vi.fn())).rejects.toThrow("couldn't verify");
    expect(change).not.toHaveBeenCalled();
    await rename(file(kept), file("elsewhere"));
    await copies.switchVersion(targets, change, vi.fn());
    await expect(
      outsideWriteCopies(workspace).beforeWrite(
        kept,
        null,
        () => true,
        async () => true,
      ),
    ).resolves.toMatchObject({ kept: false });
  });

  it("recognizes a kept file even when realpath preserves an alternate folder spelling", async () => {
    const { rootPath, copies, isRecorded } = await setup();
    const folder = join(rootPath, "Photos");
    const alias = join(rootPath, "alternate");
    await mkdir(folder);
    await symlink(folder, alias, process.platform === "win32" ? "junction" : "dir");
    const film = join(folder, "a.mov");
    await writeFile(film, "local");
    await copies.beforeWrite(
      "Photos/a.mov",
      { sha256: hash("other") },
      () => true,
      isRecorded,
      async (_, name) => rename(film, join(folder, name)),
    );
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const root = await actual.realpath(rootPath);
    vi.mocked(realpath).mockImplementation((async (path: PathLike) =>
      path === alias ? join(root, "alternate") : actual.realpath(path)) as typeof realpath);
    await expect(
      copies.beforeWrite(
        "alternate/a (kept copy).mov",
        Buffer.from("local"),
        () => true,
        isRecorded,
      ),
    ).resolves.toMatchObject({ unchanged: true });
  });

  it("retires a notice before recreating its missing folder with different case", async () => {
    const { rootPath, copies, isRecorded } = await setup();
    const folder = join(rootPath, "Photos");
    const film = join(folder, "a.mov");
    await mkdir(folder);
    await writeFile(film, "local");
    await copies.beforeWrite(
      "Photos/a.mov",
      { sha256: hash("other") },
      () => true,
      isRecorded,
      async (_, name) => rename(film, join(folder, name)),
    );
    await rename(folder, join(rootPath, "saved"));
    await copies.beforeWrite(
      "photos/a (kept copy).mov",
      Buffer.from("other"),
      () => true,
      isRecorded,
    );
    expect(await readdir(join(rootPath, ".dohc/local/outside-write-copies"))).toEqual([]);
  });

  it("allows a decomposed folder spelling from realpath only on macOS", async () => {
    const { rootPath, copies, isRecorded } = await setup();
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const folder = "Café";
    const onDisk = join(rootPath, folder.normalize("NFD"));
    await mkdir(onDisk);
    vi.mocked(realpath).mockImplementation((async (path: PathLike) =>
      actual.realpath(path === join(rootPath, folder) ? onDisk : path)) as typeof realpath);
    const place = copies.beforeWrite(
      "Café/a.mov",
      { sha256: hash("other") },
      () => true,
      isRecorded,
    );
    if (process.platform === "darwin")
      await expect(place).resolves.toMatchObject({ useHead: true });
    else await expect(place).rejects.toThrow("linked folder");
  });

  it("retires a missing notice before reuse with a Unicode-equivalent name", async () => {
    const { rootPath, copies, isRecorded } = await setup();
    const film = join(rootPath, "Straße.mov");
    await writeFile(film, "local");
    await copies.beforeWrite(
      "Straße.mov",
      { sha256: hash("other") },
      () => true,
      isRecorded,
      async (_, name) => rename(film, join(rootPath, name)),
    );
    await rename(join(rootPath, "Straße (kept copy).mov"), film);
    await copies.beforeWrite(
      "STRASSE (kept copy).mov",
      Buffer.from("other"),
      () => true,
      isRecorded,
    );
    expect(await readdir(join(rootPath, ".dohc/local/outside-write-copies"))).toEqual([]);
  });

  it("never falls back to an ordinary replacement after a save while reading a kept file", async () => {
    const { rootPath, copies, isRecorded } = await setup();
    const film = join(rootPath, "film.mov");
    const copy = "film (kept copy).mov";
    const kept = join(rootPath, copy);
    await writeFile(film, "local");
    await copies.beforeWrite(
      "film.mov",
      { sha256: hash("incoming") },
      () => true,
      isRecorded,
      async (_, name) => rename(film, join(rootPath, name)),
    );
    await writeFile(film, "local");
    const editor = await open(film, "a");
    try {
      const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
      let swapped = false;
      vi.mocked(lstat).mockImplementation((async (path: PathLike, options?: StatOptions) => {
        const entry = await actual.lstat(path, options);
        if (!swapped && path === kept && options?.bigint) {
          swapped = true;
          await rename(film, kept);
        }
        return entry;
      }) as typeof lstat);
      const arrive = () => copies.beforeWrite(copy, Buffer.from("local"), () => true, isRecorded);
      await expect(arrive()).rejects.toThrow("changed");
      expect(swapped).toBe(true);
      await expect(arrive()).resolves.toMatchObject({ unchanged: true });
      await editor.write(" edit");
      expect(await readFile(kept, "utf8")).toBe("local edit");
    } finally {
      await editor.close();
    }
  });

  it.each([false, true])(
    "retires the old notice before a kept name is reused, interrupted=%s",
    async (interrupted) => {
      const { rootPath, workspace, copies, isRecorded } = await setup();
      const film = join(rootPath, "film.mov");
      const name = "film (kept copy).mov";
      const kept = join(rootPath, name);
      const aside = join(rootPath, "elsewhere.mov");
      const move = () =>
        copies.beforeWrite(
          "film.mov",
          { sha256: hash("incoming") },
          () => true,
          isRecorded,
          async (_, destination) => {
            if (interrupted) await rename(aside, film);
            await rename(film, join(rootPath, destination));
            if (interrupted) throw new Error("lost reply");
          },
        );
      for (const reuse of ["write", "keep"]) {
        await writeFile(film, "local");
        if (interrupted) {
          await writeFile(aside, "new writer");
          await expect(move()).rejects.toThrow("lost reply");
        } else await move();
        expect(await copies.list()).toHaveLength(interrupted ? 0 : 1);
        await rename(kept, aside);
        if (reuse === "write") {
          await copies.beforeWrite(name, Buffer.from("incoming"), () => true, isRecorded);
          await writeFile(kept, "incoming");
          for (const state of [copies, outsideWriteCopies(workspace)]) {
            await expect(
              state.beforeWrite(
                name,
                null,
                () => true,
                async () => true,
              ),
            ).resolves.toMatchObject({ kept: false });
            expect(await state.list()).toEqual([]);
          }
          await unlink(kept);
        } else {
          await writeFile(film, "second");
          await copies.beforeWrite(
            "film.mov",
            { sha256: hash("incoming") },
            () => true,
            isRecorded,
            async (_, destination) => rename(film, join(rootPath, destination)),
          );
          expect(await outsideWriteCopies(workspace).list()).toEqual([
            ["film.mov", name, expect.any(String)],
          ]);
          expect(await readdir(join(rootPath, ".dohc/local/outside-write-copies"))).toHaveLength(1);
        }
        expect(await readFile(aside, "utf8")).toBe(interrupted ? "new writer" : "local");
        await unlink(aside);
      }
    },
  );

  it("forgets a kept name replaced by an empty folder before a file arrives", async () => {
    const { rootPath, copies, workspace, isRecorded } = await setup();
    const file = (path: string) => join(rootPath, path);
    const kept = "a (kept copy).mov";
    await writeFile(file("a.mov"), "local");
    await copies.beforeWrite(
      "a.mov",
      { sha256: hash("other") },
      () => true,
      isRecorded,
      async (_, dest) => rename(file("a.mov"), file(dest)),
    );
    await rename(file(kept), file("elsewhere.mov"));
    await mkdir(file(kept));
    await copies.beforeWrite(kept, Buffer.from("other"), () => true, isRecorded);
    await rmdir(file(kept));
    await writeFile(file(kept), "other");
    expect(await outsideWriteCopies(workspace).list()).toEqual([]);
    await expect(
      copies.beforeWrite(
        kept,
        null,
        () => true,
        async () => true,
      ),
    ).resolves.toMatchObject({ kept: false });
  });

  it.each(["ENOTDIR", "EACCES"])(
    "does not let a parent folder with %s block another kept copy",
    async (code) => {
      const { rootPath, copies, workspace, isRecorded } = await setup();
      const file = (path: string) => join(rootPath, path);
      const move = async (folder: string) => {
        const path = folder + "/a.mov";
        await mkdir(file(folder));
        await writeFile(file(path), "local");
        await copies.beforeWrite(
          path,
          { sha256: hash("other") },
          () => true,
          isRecorded,
          async (_, dest) => rename(file(path), file(folder + "/" + dest)),
        );
      };
      await move("first");
      if (code === "ENOTDIR") {
        await rename(file("first"), file("elsewhere"));
        await writeFile(file("first"), "new");
      }
      const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
      vi.mocked(lstat).mockImplementation((async (path: PathLike, options?: StatOptions) => {
        if (path === file("first/a (kept copy).mov"))
          throw Object.assign(new Error(code), { code });
        return actual.lstat(path, options);
      }) as typeof lstat);
      await move("second");
      const report = vi.fn();
      const reopened = outsideWriteCopies(workspace);
      expect(await reopened.list(report)).toEqual([
        ["second/a.mov", "second/a (kept copy).mov", expect.any(String)],
      ]);
      if (code === "EACCES") {
        expect(report).toHaveBeenCalledTimes(1);
        vi.mocked(lstat).mockRestore();
        expect(await reopened.list()).toHaveLength(2);
      } else {
        expect(await readFile(file("elsewhere/a (kept copy).mov"), "utf8")).toBe("local");
      }
    },
  );

  // The engine identifies its temporary file in the pending receipt
  // before moving either directory entry.
  async function stageArrival(root: string, identity: string, receiptId?: string) {
    const staged = join(root, "incoming.tmp");
    await writeFile(staged, "other");
    const entry = await lstat(staged, { bigint: true });
    const prefix = join(
      root,
      `.dohc/local/outside-write-copies/moved-${receiptId}.json.${identity.replace(":", ".")}`,
    );
    await rename(prefix + ".moving", `${prefix}.${hash("other")}.${entry.dev}.${entry.ino}.moving`);
    return staged;
  }

  it.each(["gone", "replaced", "never moved"])(
    "checks both names after a lost second move reply, destination %s",
    async (destination) => {
      const { rootPath, copies, workspace, isRecorded } = await setup();
      const file = (path: string) => join(rootPath, path);
      const kept = "a (kept copy).mov";
      const next = "a (kept copy 2).mov";
      await writeFile(file("a.mov"), "local");
      await copies.beforeWrite(
        "a.mov",
        { sha256: hash("incoming") },
        () => true,
        isRecorded,
        async (_, name) => rename(file("a.mov"), file(name)),
      );
      const original = await copies.list();
      await expect(
        copies.beforeWrite(
          kept,
          Buffer.from("other"),
          () => true,
          isRecorded,
          async (_, name, identity, receiptId) => {
            if (destination !== "never moved") {
              const staged = await stageArrival(rootPath, identity, receiptId);
              await rename(file(kept), file(name));
              await rename(staged, file(kept));
            }
            throw new Error("lost reply");
          },
        ),
      ).rejects.toThrow("lost reply");
      if (destination !== "never moved") await rename(file(next), file("elsewhere.mov"));
      if (destination === "replaced") await writeFile(file(next), "another");
      const reopened = outsideWriteCopies(workspace);
      expect(await reopened.list()).toEqual(destination === "never moved" ? original : []);
      if (destination === "never moved") {
        await expect(
          reopened.beforeWrite(
            kept,
            null,
            () => true,
            async () => true,
          ),
        ).rejects.toThrow("Move");
      } else {
        await expect(
          reopened.beforeWrite(
            kept,
            null,
            () => true,
            async () => true,
          ),
        ).resolves.toMatchObject({ kept: false });
        expect(await readFile(file("elsewhere.mov"), "utf8")).toBe("local");
      }
    },
  );

  it.each(["local", "other"])(
    "keeps the first notice if an editor saves %s before the second move",
    async (bytes) => {
      const { rootPath, copies, workspace, isRecorded } = await setup();
      const file = (path: string) => join(rootPath, path);
      const kept = "a (kept copy).mov";
      await writeFile(file("a.mov"), "local");
      await copies.beforeWrite(
        "a.mov",
        { sha256: hash("incoming") },
        () => true,
        isRecorded,
        async (_, name) => rename(file("a.mov"), file(name)),
      );
      const original = await copies.list();
      await writeFile(file("edit"), bytes);
      const writer = await open(file("edit"), "a");
      try {
        await expect(
          copies.beforeWrite(
            kept,
            Buffer.from("other"),
            () => true,
            isRecorded,
            async (_, _name, identity, receiptId) => {
              const staged = await stageArrival(rootPath, identity, receiptId);
              await rename(file("edit"), file(kept));
              await unlink(staged);
              throw new Error("stale");
            },
          ),
        ).rejects.toThrow("stale");
        const reopened = outsideWriteCopies(workspace);
        expect(await reopened.list()).toEqual(original);
        if (bytes === "other") {
          await expect(
            reopened.beforeWrite(kept, Buffer.from(bytes), () => true, isRecorded),
          ).resolves.toMatchObject({ unchanged: true });
        }
        await writer.write(" extra");
        expect(await readFile(file(kept), "utf8")).toBe(bytes + " extra");
        await expect(
          reopened.beforeWrite(
            kept,
            null,
            () => true,
            async () => true,
          ),
        ).rejects.toThrow("Move");
      } finally {
        await writer.close();
      }
    },
  );

  it.each([false, true])(
    "retries a copy under a broken folder link without blocking another folder, interrupted=%s",
    async (interrupted) => {
      const { rootPath, workspace, copies, isRecorded } = await setup();
      const file = (path: string) => join(rootPath, path);
      async function arrive(state: typeof copies, dir: string, lost: boolean) {
        const path = dir + "/a.mov";
        await mkdir(file(dir));
        await writeFile(file(path), "local");
        return state.beforeWrite(
          path,
          { sha256: hash("incoming") },
          () => true,
          isRecorded,
          async (_, name) => {
            await rename(file(path), file(dir + "/" + name));
            if (lost) throw new Error("lost reply");
          },
        );
      }
      const first = arrive(copies, "first", interrupted);
      if (interrupted) await expect(first).rejects.toThrow("lost reply");
      else await first;
      await rename(file("first"), file("saved"));
      await symlink(
        file("nowhere"),
        file("first"),
        process.platform === "win32" ? "junction" : "dir",
      );
      const reopened = outsideWriteCopies(workspace);
      await arrive(reopened, "second", false);
      const report = vi.fn();
      expect(await reopened.list(report)).toEqual([
        ["second/a.mov", "second/a (kept copy).mov", expect.any(String)],
      ]);
      expect(report).toHaveBeenCalled();
      await expect(
        reopened.beforeWrite(
          "first/a (kept copy).mov",
          Buffer.from("next"),
          () => true,
          isRecorded,
        ),
      ).rejects.toThrow();
      await unlink(file("first"));
      await rename(file("saved"), file("first"));
      expect(await reopened.list()).toHaveLength(2);
    },
  );

  it("does not replace the original if the durable receipt fails", async () => {
    const { rootPath, copies, isRecorded } = await setup();
    await writeFile(join(rootPath, "n.md"), "AGENT-1");
    vi.spyOn(durableFiles, "atomicWriteFile").mockRejectedValueOnce(
      new Error("receipt flush failed"),
    );
    const cause = await copies
      .beforeWrite("n.md", Buffer.from("OWNER-1"), () => true, isRecorded)
      .catch((error) => error as unknown);
    expect(cause).toBeInstanceOf(Error);
    const error = await OutsideWriteCopyError.from("n.md", cause, rootPath);
    expect(error.message.split("\n").slice(0, 3)).toEqual([
      "dohc could not keep a copy of n.md",
      "Check that dohc can write to the workspace folder, then choose Try again.",
      "Until then, dohc leaves n.md as it was.",
    ]);
    expect(error.message).toContain(`Workspace folder: ${rootPath}\nCause: receipt flush failed`);
    expect(await readFile(join(rootPath, "n.md"), "utf8")).toBe("AGENT-1");
    expect((await readdir(rootPath)).filter((name) => name.includes("kept copy"))).toEqual([]);
    expect(await outsideWriteCopies({ workspaceId: "outside-copy", rootPath }).list()).toEqual([]);
  });
});
