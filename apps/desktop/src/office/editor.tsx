import { createRoot } from "react-dom/client";
import { configureFontCdn } from "@betteroffice/fonts";
import "@betteroffice/docx-react/styles.css";
import "./offline";

configureFontCdn({ baseUrl: false, remote: "off" });

async function edit(port: MessagePort, file: Uint8Array, fileName: string) {
  const root = createRoot(document.getElementById("root")!);
  let save: (() => Promise<unknown>) | undefined;
  const failure = () => port.postMessage({ kind: "error" });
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
    onReady: (editor: { save: () => Promise<unknown> }) => {
      save = () => editor.save();
      port.postMessage({ kind: "ready" });
    },
  };
  port.onmessage = async ({ data }) => {
    if (data?.kind !== "export" || !save) return;
    try {
      const answer = await save();
      if (!(answer instanceof Uint8Array || answer instanceof ArrayBuffer)) throw new Error();
      const bytes = new Uint8Array(answer);
      port.postMessage({ kind: "export", bytes, id: data.id }, [bytes.buffer]);
    } catch {
      port.postMessage({ kind: "error", id: data.id });
    }
  };
  try {
    if (/\.docx$/i.test(fileName)) {
      const { DocxEditor } = await import("@betteroffice/docx-react");
      root.render(<DocxEditor {...props} />);
    } else if (/\.xlsx$/i.test(fileName)) {
      const { XlsxEditor } = await import("@betteroffice/xlsx-react");
      root.render(<XlsxEditor {...props} />);
    } else if (/\.pptx$/i.test(fileName)) {
      const { PptxEditor } = await import("@betteroffice/pptx-react");
      root.render(<PptxEditor {...props} />);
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
