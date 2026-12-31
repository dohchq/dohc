import { ArrowUpRight, ChevronLeft, ChevronRight, Minus, Plus } from "lucide-react";
import { createElement, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { Sheet, WordBlock } from "../../ipc/documentPreview";
import { bridge } from "../bridge";
import { ipcErrorMessage } from "../ipcError";
import { useRequestSequence } from "../useRequestSequence";
import { useRevisionChange } from "../workspace/useRevisionChange";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import type { Reply } from "./documentPdf.worker";
import "./documentPreview.css";

interface Props {
  workspaceId: string;
  path: string;
  revision: number;
}

export function DocumentPreview({ workspaceId, path, revision }: Props) {
  const key = JSON.stringify([workspaceId, path]);
  const {
    value: lastRead,
    pending,
    error,
    retry,
  } = useWorkspaceQuery(useWorkspaceSession(), {
    key,
    load: async (signal) => {
      const api = bridge();
      const requestId = crypto.randomUUID();
      const cancel = () => {
        void api.readDocumentPreview({ workspaceId, requestId, cancel: true }).catch(() => {});
      };
      signal.addEventListener("abort", cancel, { once: true });
      try {
        return await api.readDocumentPreview({ workspaceId, requestId, relativePath: path });
      } finally {
        signal.removeEventListener("abort", cancel);
      }
    },
  });
  // A retry can lose access. Never display the previous answer in that case.
  const value = error === null ? lastRead : undefined;
  // A saved change reads again behind the shown preview, so its page, zoom and
  // sheet stay. Try again shows Opening… until the new answer arrives.
  const [quiet, setQuiet] = useState(false);
  const shown = value !== undefined;
  useRevisionChange(revision, () => {
    setQuiet(shown);
    void retry();
  });
  const again = () => {
    setQuiet(false);
    void retry();
  };
  const open = <OpenOriginal workspaceId={workspaceId} path={path} />;
  function failure(message: string) {
    return (
      <div className="cv-doc-state" role="alert">
        {message}
        <div>
          <button type="button" onClick={again}>
            Try again
          </button>
          {(value?.kind === "error" || value?.kind === "pdf") && open}
        </div>
      </div>
    );
  }
  function content() {
    if ((pending && !(quiet && value)) || (!error && !value))
      return (
        <div className="cv-doc-state" role="status">
          Opening…
        </div>
      );
    if (value?.kind === "excel") return <Workbook sheets={value.sheets} />;
    if (value?.kind === "slides") return <Slides slides={value.slides} />;
    if (value?.kind === "pdf") return <Pdf bytes={value.bytes} failure={failure} />;
    if (value?.kind === "word")
      return (
        <>
          {value.legacy && <div className="cv-doc-bar">Formatting not shown{open}</div>}
          <Word blocks={value.blocks} />
        </>
      );
    return failure(
      value?.kind === "error"
        ? value.message
        : ipcErrorMessage(error, "Could not preview this file."),
    );
  }
  return (
    <div className="cv-document" key={key}>
      {content()}
    </div>
  );
}

function OpenOriginal({ workspaceId, path }: Pick<Props, "workspaceId" | "path">) {
  const requests = useRequestSequence();
  const [failure, fail] = useState("");
  function open() {
    const token = requests.next();
    fail("");
    void bridge()
      .openFileExternally({ workspaceId, relativePath: path })
      .catch((error) => {
        if (requests.isCurrent(token)) fail(ipcErrorMessage(error, "Could not open the original."));
      });
  }
  return (
    <>
      {failure && <span role="alert">{failure}</span>}
      <button type="button" title="Open in the default app" onClick={open}>
        Open <ArrowUpRight size={14} aria-hidden />
      </button>
    </>
  );
}

function Word({ blocks }: { blocks: WordBlock[] }) {
  return (
    <article tabIndex={0} className="cv-doc-scroll cv-word">
      {blocks.map((block, i) =>
        "rows" in block ? (
          <table key={i}>
            <tbody>
              {block.rows.map((row, r) => (
                <tr key={r}>
                  {row.map((cell, c) => (
                    <td key={c}>{cell}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          createElement(
            block.heading ? "h" + block.heading : "p",
            { key: i },
            block.text || "\u00a0",
          )
        ),
      )}
    </article>
  );
}

function Pager({
  page,
  pages,
  change,
}: {
  page: number;
  pages: number;
  change: (page: number) => void;
}) {
  return (
    <span className="cv-doc-pager">
      <button
        type="button"
        aria-label="Previous page"
        disabled={page <= 1}
        onClick={() => change(page - 1)}
      >
        <ChevronLeft size={16} />
      </button>
      <span aria-live="polite">
        {page} / {pages}
      </span>
      <button
        type="button"
        aria-label="Next page"
        disabled={page >= pages}
        onClick={() => change(page + 1)}
      >
        <ChevronRight size={16} />
      </button>
    </span>
  );
}

function Slides({ slides }: { slides: string[] }) {
  const [selected, select] = useState(1);
  const page = Math.min(selected, slides.length);
  const [title, ...body] = slides[page - 1]!.split("\n");
  return (
    <>
      <div className="cv-doc-bar">
        Slide text
        <Pager page={page} pages={slides.length} change={select} />
      </div>
      <article className="cv-doc-scroll cv-word" tabIndex={0} key={page}>
        {title ? (
          <>
            <h1>{title}</h1>
            <p>{body.join("\n")}</p>
          </>
        ) : (
          <p>No text on this slide.</p>
        )}
      </article>
    </>
  );
}

function columnName(column: number): string {
  const letter = String.fromCharCode(65 + (column % 26));
  return column < 26 ? letter : columnName(Math.floor(column / 26) - 1) + letter;
}

function Workbook({ sheets }: { sheets: Sheet[] }) {
  const [chosen, select] = useState(0);
  const [turned, turn] = useState(1);
  // A revised file can have fewer sheets or rows than the one on screen.
  const selected = Math.min(chosen, sheets.length - 1);
  const { name, rows, columns } = sheets[selected];
  const count = Math.min(100, Math.floor(3000 / Math.max(1, columns)));
  const page = Math.min(turned, Math.max(1, Math.ceil(rows.length / count)));
  const start = (page - 1) * count;
  const letters = Array.from({ length: columns }, (_, i) => columnName(i));
  return (
    <>
      <div className="cv-doc-bar">
        <select
          aria-label="Sheet"
          value={selected}
          onChange={(event) => {
            select(Number(event.target.value));
            turn(1);
          }}
        >
          {sheets.map((sheet, i) => (
            <option key={i} value={i}>
              {sheet.name}
            </option>
          ))}
        </select>
        {rows.length > count && (
          <Pager page={page} pages={Math.ceil(rows.length / count)} change={turn} />
        )}
      </div>
      {rows.length ? (
        <div className="cv-doc-scroll cv-sheet" key={selected + "-" + page} tabIndex={0}>
          <table aria-label={name}>
            <thead>
              <tr>
                <th />
                {letters.map((col) => (
                  <th key={col} scope="col">
                    {col}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.slice(start, start + count).map((row, i) => (
                <tr key={i}>
                  <th scope="row">{i + 1 + start}</th>
                  {letters.map((col, j) => (
                    <td key={col}>
                      {row[j] === null ? (
                        <em title="The file has no saved result for this formula.">
                          Result unavailable
                        </em>
                      ) : (
                        row[j]
                      )}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="cv-doc-state">Empty sheet</div>
      )}
    </>
  );
}

function Pdf({ bytes, failure }: { bytes: Uint8Array; failure: (message: string) => ReactNode }) {
  const [page, turn] = useState(1);
  const [pages, ready] = useState(0);
  const [zoom, setZoom] = useState(100);
  // A revised file keeps the page and zoom, but not the last file's error.
  const [failed, setFailed] = useState<{ bytes: Uint8Array; message: string }>();
  const error = failed?.bytes === bytes ? failed.message : "";
  // The worker can render only once it has read these bytes.
  const [loaded, load] = useState<Uint8Array>();
  const [pending, busy] = useState(true);
  const area = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const worker = useRef<Worker | null>(null);
  const request = useRef(0);
  const deadline = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [width, resize] = useState(0);

  useLayoutEffect(() => {
    const element = area.current;
    if (!element) return;
    resize(element.clientWidth);
    let timer: ReturnType<typeof setTimeout>;
    const observer = new ResizeObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(() => resize(element.clientWidth), 100);
    });
    observer.observe(element);
    return () => {
      clearTimeout(timer);
      observer.disconnect();
    };
  }, [error]);

  useEffect(() => {
    const instance = new Worker(new URL("./documentPdf.worker.ts", import.meta.url), {
      type: "module",
    });
    worker.current = instance;
    const fail = (message: string) => setFailed({ bytes, message });
    instance.onerror = () => fail("The PDF reader could not start.");
    instance.onmessage = ({ data }: MessageEvent<Reply>) => {
      if ("error" in data) return fail(data.error);
      if ("pages" in data) {
        ready(data.pages);
        turn((page) => Math.min(page, data.pages));
        load(bytes);
        return;
      }
      const target = canvas.current;
      if (!target || request.current !== data.id) {
        data.bitmap.close();
        return;
      }
      target.width = data.bitmap.width;
      target.height = data.bitmap.height;
      target.getContext("bitmaprenderer")!.transferFromImageBitmap(data.bitmap);
      clearTimeout(deadline.current);
      busy(false);
    };
    const input = bytes.slice();
    instance.postMessage(
      { bytes: input, assets: new URL("./document-pdf/", document.baseURI).href },
      [input.buffer],
    );
    return () => {
      instance.onmessage = instance.onerror = null;
      instance.terminate();
      worker.current = null;
    };
  }, [bytes]);

  useEffect(() => {
    if (error) {
      worker.current?.terminate();
      return;
    }
    if (!width) return;
    deadline.current = setTimeout(
      () => setFailed({ bytes, message: "Preview took more than 15 seconds." }),
      15000,
    );
    if (pages && loaded === bytes) {
      busy(true);
      worker.current?.postMessage({
        page,
        id: ++request.current,
        width: Math.min(4096, Math.ceil((width * Math.max(1.5, devicePixelRatio) * zoom) / 100)),
      });
    }
    return () => clearTimeout(deadline.current);
  }, [pages, page, width, zoom, error, loaded, bytes]);

  useLayoutEffect(() => {
    area.current?.scrollTo(0, 0);
  }, [page]);

  if (error) return failure(error);
  return (
    <>
      {pages > 0 && (
        <div className="cv-doc-bar">
          <Pager page={page} pages={pages} change={turn} />
          <span className="cv-doc-pager">
            <button
              type="button"
              aria-label="Zoom out"
              disabled={zoom <= 50}
              onClick={() => setZoom(zoom - 25)}
            >
              <Minus size={15} />
            </button>
            <button type="button" title="Fit width" onClick={() => setZoom(100)}>
              {zoom}%
            </button>
            <button
              type="button"
              aria-label="Zoom in"
              disabled={zoom >= 300}
              onClick={() => setZoom(zoom + 25)}
            >
              <Plus size={15} />
            </button>
          </span>
        </div>
      )}
      <div className="cv-doc-scroll cv-pdf" ref={area} tabIndex={0} aria-busy={pending}>
        <canvas ref={canvas} aria-label={`PDF page ${page}`} style={{ width: zoom + "%" }} />
        {pending && <span role="status">Rendering…</span>}
      </div>
    </>
  );
}
