export type BodySequenceModules = {
  BodySequence: typeof import("@dohc/ydoc-projection/body-sequence-tiptap").BodySequence;
  editor: typeof import("@dohc/ydoc-projection/body-sequence-editor");
};

export type CollaborationExtensions = {
  bodySequence: BodySequenceModules;
};

export type CollaborationExtensionsLoad =
  | { status: "loading" }
  | { status: "ready"; extensions: CollaborationExtensions }
  | { status: "failed"; error: Error };

export function collaborationLoadError(error: unknown): Error {
  return error instanceof Error
    ? error
    : new Error("dohc could not load the live editor.", { cause: error });
}

let collaborationExtensionsPromise: Promise<CollaborationExtensions> | null = null;
let collaborationExtensionsLoad: CollaborationExtensionsLoad = { status: "loading" };

/** Read during render, so once the extensions have loaded, a live note's
 *  editor mounts in its first commit instead of painting loading rows over
 *  the note's text. */
export function currentCollaborationExtensionsLoad(): CollaborationExtensionsLoad {
  return collaborationExtensionsLoad;
}

export function loadCollaborationExtensions(): Promise<CollaborationExtensions> {
  collaborationExtensionsPromise ??= Promise.all([
    import("@dohc/ydoc-projection/body-sequence-tiptap"),
    import("@dohc/ydoc-projection/body-sequence-editor"),
  ]).then(
    ([bodySequenceTiptap, bodySequenceEditor]) => {
      const extensions = {
        bodySequence: { BodySequence: bodySequenceTiptap.BodySequence, editor: bodySequenceEditor },
      };
      collaborationExtensionsLoad = { status: "ready", extensions };
      return extensions;
    },
    (error: unknown) => {
      collaborationExtensionsLoad = { status: "failed", error: collaborationLoadError(error) };
      throw error;
    },
  );
  return collaborationExtensionsPromise;
}

/** Starts the load early. A failure is kept, and the next live editor shows it. */
export function preloadCollaborationExtensions(): void {
  loadCollaborationExtensions().catch(() => undefined);
}
