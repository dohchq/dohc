import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { BinaryFileData } from "@excalidraw/excalidraw/types";
import type { ArtifactAssetDescriptor } from "@dohc/workspace-engine-client";
import type { ElementSnapshot } from "@dohc/excalidraw-scene";
import type { UseEngineDoc } from "../collab/useEngineDoc";
import { binaryFileDataFromArtifact } from "../excalidrawAssets";
import type { LiveInk } from "./canvasInk";

export type InkFiles = Readonly<Record<string, BinaryFileData>>;
const NO_FILES: InkFiles = {};
const AT_ONCE = 4;

function imageId(e: ElementSnapshot) {
  return e.type === "image" && !e.isDeleted && typeof e.fileId === "string" && e.fileId;
}

type Work = {
  session: LiveInk | null;
  asked: Set<string>;
  failed: Set<string>;
  waiting: ArtifactAssetDescriptor[];
  running: number;
};

// The images a drawing shows, for its picture and its editor. An image that
// fails to load waits for a retry and leaves the rest of the drawing alone.
export function useInkFiles(
  session: LiveInk | null,
  elements: readonly ElementSnapshot[],
  read: UseEngineDoc["readArtifactAsset"],
) {
  const [loaded, setLoaded] = useState<{ session: LiveInk | null; files: InkFiles }>({
    session: null,
    files: NO_FILES,
  });
  const [failed, setFailed] = useState<{ session: LiveInk; ids: ReadonlySet<string> } | null>(null);
  // A deleted image can come back through undo. Count its asset once while any copy is visible.
  const failures = useMemo(() => {
    if (!failed || failed.session !== session) return 0;
    const visible = new Set<string>();
    for (const e of elements) {
      const id = imageId(e);
      if (id && failed.ids.has(id)) visible.add(id);
    }
    return visible.size;
  }, [failed, session, elements]);
  const [attempt, setAttempt] = useState(0);
  const reader = useRef(read);
  reader.current = read;
  // One set of loads for each open document.
  const work = useRef<Work>(null);

  useEffect(() => {
    if (work.current?.session !== session) {
      work.current = { session, asked: new Set(), failed: new Set(), waiting: [], running: 0 };
      setFailed(null);
    }
    const now = work.current;
    if (!session) return;
    const { assets } = session.scene();
    for (const e of elements) {
      const id = imageId(e);
      const asset = id && assets[id];
      if (!asset || now.asked.has(id)) continue;
      now.asked.add(id);
      now.waiting.push(asset);
    }
    const load = async (asset: ArtifactAssetDescriptor) => {
      try {
        const file = binaryFileDataFromArtifact(asset, await reader.current(asset));
        // One that reads but can't show is still a missing image.
        if (!file) now.failed.add(asset.id);
        else if (work.current === now)
          setLoaded((last) => ({
            session,
            files: { ...(last.session === session ? last.files : NO_FILES), [asset.id]: file },
          }));
      } catch {
        now.failed.add(asset.id);
      }
      now.running -= 1;
      if (work.current !== now) return;
      pump();
      if (!now.running && now.failed.size) setFailed({ session, ids: new Set(now.failed) });
    };
    const pump = () => {
      while (now.running < AT_ONCE && now.waiting.length) {
        now.running += 1;
        void load(now.waiting.shift()!);
      }
    };
    pump();
  }, [session, elements, attempt]);
  useEffect(() => () => void (work.current = null), []);

  const retry = useCallback(() => {
    const now = work.current;
    if (!now) return;
    for (const id of now.failed) now.asked.delete(id);
    now.failed.clear();
    setFailed(null);
    setAttempt((n) => n + 1);
  }, []);
  return { files: loaded.session === session ? loaded.files : NO_FILES, failures, retry };
}
