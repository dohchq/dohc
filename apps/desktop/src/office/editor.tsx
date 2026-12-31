import "./offline";
import { createRoot } from "react-dom/client";
import { configureFontCdn } from "@betteroffice/fonts";
import "@betteroffice/docx-react/styles.css";

configureFontCdn({ baseUrl: false, remote: "off" });

async function edit(port: MessagePort, file: Uint8Array, fileName: string) {
  const root = createRoot(document.getElementById("root")!);
  let save: (() => Promise<ArrayBuffer | Uint8Array | null>) | undefined;
  let warning: "formatting" | "structure" | "formula" | "reference" | undefined;
  const failure = (_?: unknown, info?: { recoverable: boolean }) => {
    if (!info?.recoverable) port.postMessage({ kind: "error" });
  };
  function ready(exportFile: NonNullable<typeof save>) {
    save = exportFile;
    port.postMessage({ kind: "ready" });
  }
  const props = {
    file,
    fileName,
    downloadOnSave: false,
    onDocumentChange: () => port.postMessage({ kind: "changed" }),
    onSaveRequest: () => {
      port.postMessage({ kind: "request" });
      return false;
    },
    onError: failure,
  };
  port.onmessage = async ({ data }) => {
    if (data?.kind !== "export" || !save) return;
    try {
      warning = undefined;
      const answer = await save();
      if (!(answer instanceof Uint8Array || answer instanceof ArrayBuffer)) throw new Error();
      const bytes = new Uint8Array(answer);
      port.postMessage({ kind: "export", bytes, id: data.id, warning }, [bytes.buffer]);
    } catch {
      port.postMessage({ kind: "error", id: data.id });
    }
  };
  try {
    if (/\.docx$/i.test(fileName)) {
      const { DocxEditor } = await import("@betteroffice/docx-react");
      root.render(
        <DocxEditor
          {...props}
          showFileOpen={false}
          showHelpMenu={false}
          onOpen={() => failure()}
          onReady={(editor) => ready(() => editor.save())}
          onSave={(_, info) => {
            if (info?.structureDropped?.length) warning = "structure";
            else if (info?.keptUnchanged) warning = "formatting";
          }}
        />,
      );
    } else if (/\.xlsx$/i.test(fileName)) {
      const { XlsxEditor } = await import("@betteroffice/xlsx-react");
      root.render(
        <XlsxEditor
          {...props}
          onReady={(editor) =>
            ready(async () => {
              const result = await editor.save({ warnings: true });
              if (result.warnings.length)
                warning = result.warnings.some((w) => w.code === "unrewritable-formula")
                  ? "formula"
                  : "reference";
              return result.bytes;
            })
          }
        />,
      );
    } else if (/\.pptx$/i.test(fileName)) {
      const { PptxEditor } = await import("@betteroffice/pptx-react");
      root.render(<PptxEditor {...props} onReady={(editor) => ready(() => editor.save())} />);
    } else failure();
  } catch {
    failure();
  }
}

// Each editor gets one document and one private reply port. No file paths,
// account information or desktop bridge enter this frame.
window.addEventListener("message", function start(event) {
  if (event.source !== window.parent || window.parent === window || !event.ports[0]) return;
  window.removeEventListener("message", start);
  void edit(event.ports[0], event.data.bytes, event.data.name);
});
