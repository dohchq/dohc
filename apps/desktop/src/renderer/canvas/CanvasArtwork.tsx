import { FileSpreadsheet, FileText, FileType, Film, PanelTop, Presentation } from "lucide-react";
import { useState } from "react";
import { assetUrl } from "../editor/imageSrc";
import { KindGlyph, listedFileKind } from "../ui/KindGlyph";
import { chatFileLook } from "../workbench/chatFileLook";
import type { LibraryItem } from "./canvasLibrary";

export function CanvasFileIcon({ path }: { path: string }) {
  if (/\.pptx$/i.test(path)) return <Presentation size={17} className="cv-red" />;
  if (/\.xlsx?$/i.test(path)) return <FileSpreadsheet size={17} className="cv-green" />;
  if (/\.docx?$/i.test(path)) return <FileText size={17} className="cv-blue" />;
  if (/\.pdf$/i.test(path)) return <FileType size={17} className="cv-red" />;
  if (chatFileLook(path) === "video") return <Film size={17} />;
  return <KindGlyph kind={listedFileKind(path, undefined)} size={17} />;
}

export function CanvasArtwork({
  item,
  workspaceId,
  cover,
}: {
  item: LibraryItem;
  workspaceId: string;
  cover?: string;
}) {
  const [failed, setFailed] = useState("");
  const { source } = item;
  const kind = source.kind === "table" ? (source.view?.kind ?? "table") : source.kind;
  const image =
    source.kind === "file" && /\.(png|webp|jpe?g|gif|avif|bmp)$/i.test(source.path)
      ? source.path
      : cover;
  return (
    <span className="cv-art" aria-hidden data-art={kind}>
      {image && image !== failed ? (
        <img
          src={assetUrl(workspaceId, image)}
          alt=""
          loading="lazy"
          onError={() => setFailed(image)}
        />
      ) : item.recordId !== undefined ? (
        <span className="cv-mini-file">
          <PanelTop />
          <b>Record</b>
        </span>
      ) : kind === "table" ? (
        <span className="cv-mini-table">
          {(item.fields?.slice(0, 3) ?? []).map((f) => (
            <b key={f.fieldId}>{f.name}</b>
          ))}
        </span>
      ) : kind === "file" ? (
        <span className="cv-mini-file">
          <CanvasFileIcon path={source.path} />
          <b>{source.path.split(".").pop()?.slice(0, 6)}</b>
        </span>
      ) : (
        <span className="cv-mini">
          <i />
          <i />
          <i />
        </span>
      )}
    </span>
  );
}
