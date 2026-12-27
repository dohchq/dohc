import { useId, useLayoutEffect, useRef, useState } from "react";
import { Crosshair, Plus, Minus } from "dohc/icons";
import type { Point, Visit } from "./planner";

type XY = { x: number; y: number };
type Marker = XY & { dx: number; label: string; width: number };
type Props = {
  visits: Visit[];
  active?: string;
  before?: Visit[];
  hover: (id?: string) => void;
  choose: (index: number) => void;
  pin?: (point: Point) => void;
  draftPoint?: Point;
};

const clamp = (n: number, a: number, b: number) => Math.max(a, Math.min(n, b));
const range = (n: number) => Array.from({ length: n }, (_, i) => i);

// A small linocut for the Kyoto chapter.
export function Skyline() {
  return (
    <svg className="skyline" viewBox="0 0 290 96" aria-hidden>
      <defs>
        <pattern
          id="hatch"
          width="4"
          height="5"
          patternUnits="userSpaceOnUse"
          patternTransform="rotate(35)"
        >
          <path d="M0 0V5" stroke="#294c4b" strokeWidth="1" />
        </pattern>
      </defs>
      <circle cx="174" cy="48" r="37" fill="#e45432" />
      <path fill="#f4f0e4" d="M110 32l59 2-36 3zm65 16l78-3v6zm-70-6l48 3-53 1z" />
      <path fill="#b6c5ae" d="M17 96l42-25 10-3 31-23 34 22 12-6 15 8 46-24 23 15 31 23 29 13z" />
      <path fill="url(#hatch)" d="M80 96l20-51 34 22 12-6 15 8 46-24 23 15 31 23 29 13z" />
      <path fill="#648886" d="M0 96l35-9 34-12 24-7 27 6 60 9 36-16 52 22 22 7z" />
      <g fill="#19384b">
        {range(18).map((i) => (
          <path
            key={i}
            transform={
              "translate(" +
              (52 + i * 10) +
              " " +
              (88 - Math.round(Math.sin(i * 2.3) * 4) - Math.abs(10 - i) * 0.7) +
              ")"
            }
            d="M0 -12l4 10-2-1 5 8-4-2 7 15H-8l6-15-4 2 5-8-3 1z"
          />
        ))}
        <path d="M25 96Q88 74 125 84T270 96Z" />
        <g transform="translate(118 0)">
          <path d="M-1 5h2l1 25h-4z" />
          {range(5).map((i) => (
            <g
              transform={"translate(0 " + (30 + i * 12) + ") scale(" + (1 + i * 0.09) + " 1)"}
              key={i}
            >
              <path d="M0 -5Q18 7 26 2L23 6L13 8V15H-13V8L-23 6-26 2Q-18 7 0-5Z" />
              <path
                d="M-10 9H10M-9 10V13M-6 10V13M6 10V13M9 10V13"
                stroke="#f4f0e4"
                strokeWidth="1"
              />
            </g>
          ))}
          {range(6).map((i) => (
            <path d={"M-3 " + (11 + i * 2.5) + "h6"} stroke="#19384b" key={i} />
          ))}
        </g>
        <path d="M46 36q6-3 9 0 3-5 10-5-7 2-10 8-4-4-9-3m22-9q4-2 7 0 4-4 9-3-6 1-9 5-3-2-7-2" />
      </g>
    </svg>
  );
}

// A small original sketch, north up. The river, train corridor and eastern
// foothills give bearings. The printed grid is texture, not a street network.
function Kyoto({
  project,
  showNames,
}: {
  showNames: boolean;
  project: (lng: number, lat: number) => XY;
}) {
  const line = (points: number[][]) =>
    points
      .map(([lng, lat]) => {
        const { x, y } = project(lng, lat);
        return x + "," + y;
      })
      .join(" ");
  const kamo = line([
    [135.779, 35.12],
    [135.768, 35.041],
    [135.771, 35.027],
    [135.7719, 35.019],
    [135.7723, 35.012],
    [135.772, 35.004],
    [135.769, 34.994],
    [135.767, 34.986],
    [135.7655, 34.98],
    [135.756, 34.965],
    [135.746, 34.953],
    [135.732, 34.939],
    [135.73, 34.9],
  ]);
  const katsura = line([
    [135.593, 35.04],
    [135.664, 35.012],
    [135.676, 35.0128],
    [135.683, 35.011],
    [135.693, 35.007],
    [135.704, 34.991],
    [135.714, 34.982],
    [135.725, 34.956],
    [135.732, 34.939],
  ]);
  const east = line([
    [135.8, 35.12],
    [135.787, 35.03],
    [135.791, 35.02],
    [135.794, 35.015],
    [135.788, 35.009],
    [135.782, 35.006],
    [135.784, 34.998],
    [135.786, 34.995],
    [135.781, 34.991],
    [135.78, 34.985],
    [135.775, 34.98],
    [135.777, 34.97],
    [135.786, 34.96],
    [135.806, 34.9],
    [136, 34.83],
    [136, 35.12],
  ]);
  const railway = line([
    [135.6, 34.95],
    [135.736, 34.978],
    [135.752, 34.985],
    [135.764, 34.985],
    [135.777, 34.981],
    [135.794, 34.983],
    [135.85, 34.99],
  ]);
  return (
    <g>
      <polygon points={east} fill="#c0d4b3" />
      {range(32).map((i) => (
        <polyline
          key={i}
          transform={"translate(" + i * 9 + " 0)"}
          points={east}
          stroke="#789774"
          strokeWidth={i % 4 ? 0.6 : 1.3}
          opacity=".54"
          fill="none"
          strokeLinejoin="round"
        />
      ))}
      {[kamo, katsura].map((points) => (
        <g key={points}>
          <polyline points={points} fill="none" stroke="#faf6e8" strokeWidth="19" />
          <polyline
            points={points}
            fill="none"
            stroke="#8ebec8"
            strokeWidth="13"
            strokeLinejoin="round"
          />
          <polyline
            points={points}
            fill="none"
            stroke="#e0f2e9"
            strokeDasharray="13 13"
            strokeWidth="1"
          />
        </g>
      ))}
      <polyline points={railway} fill="none" stroke="#817d72" strokeWidth="5" />
      <polyline
        points={railway}
        fill="none"
        stroke="#f4f0dc"
        strokeWidth="3"
        strokeDasharray="9 6"
      />
      {showNames &&
        [
          [135.745, 35.003, "SHIMOGYŌ"],
          [135.759, 34.978, "MINAMI"],
          [135.781, 35.012, "GION"],
          [135.757, 34.996, "KARASUMA"],
          [135.744, 35.019, "NIJŌ"],
          [135.752, 34.96, "FUSHIMI"],
          [135.68, 35.021, "SAGA"],
        ].map(([lng, lat, name]) => {
          const p = project(+lng, +lat);
          return (
            <text
              key={name}
              x={p.x}
              y={p.y}
              textAnchor="middle"
              fontSize="10"
              fill="#807967"
              letterSpacing="3"
            >
              {name}
            </text>
          );
        })}
    </g>
  );
}

const offsets = range(7)
  .flatMap((i) => range(7).map((j) => [(i - 3) * 37, (j - 3) * 37]))
  .sort(([a, b], [c, d]) => Math.hypot(a, b) - Math.hypot(c, d));

// Keep the geographical point intact. Offset only the badge and label.
function place(points: XY[], visits: Visit[], w: number, h: number) {
  const placed: Marker[] = [];
  points.forEach(({ x, y }, i) => {
    const name = visits[i].stop.name;
    const label = name.length > 20 ? name.slice(0, 18) + "…" : name;
    const width = Array.from(label).reduce((n, c) => n + (/[^\x00-\x7f]/.test(c) ? 12 : 7), 16);
    const free = (a: number, b: number, r: number, l: number) =>
      placed.every(
        (p) =>
          Math.abs(b - p.y) > 36 ||
          a + r < p.x + Math.min(-17, p.dx) - 3 ||
          a + l > p.x + Math.max(17, p.dx + p.width) + 3,
      );
    for (const [mx, my] of offsets) {
      for (const side of [1, -1, 0]) {
        const dx = side === 1 ? 17 : side === -1 ? -width - 17 : 0;
        const size = side ? width : 0;
        const l = Math.min(dx, -17),
          r = Math.max(dx + size, 17);
        const cy = y + my,
          cx = x + mx;
        if (cx + l < 4 || cx + r > w - 4 || cy < 18 || cy > h - 18 || !free(cx, cy, r, l)) continue;
        if (
          (cx + r > w - 53 && cy > h - 135) ||
          (cx + l < 38 && cy < 58) ||
          (cx + l < 98 && cy > h - 44)
        )
          continue;
        if (
          side &&
          points.some(
            (p, j) =>
              j !== i &&
              Math.abs(p.y - cy) < 17 &&
              p.x > cx + l - 14 &&
              p.x < cx + r + 14 &&
              Math.abs(p.x - cx) >= 29,
          )
        )
          continue;
        placed.push({ x: cx, y: cy, dx, label: side ? label : "", width: size });
        return;
      }
    }
    placed.push({ x, y, dx: 0, label: "", width: 0 });
  });
  return placed;
}

export function Atlas({ visits, before, active, choose, hover, pin, draftPoint }: Props) {
  const id = useId();
  const box = useRef<HTMLDivElement>(null);
  const [{ w, h }, resize] = useState({ w: 500, h: 440 });
  const [zoom, setZoom] = useState(1);
  const [center, setCenter] = useState<Point>();
  const drag = useRef<{ x: number; y: number; origin: Point } | null>(null);
  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) =>
      resize({ w: entry.contentRect.width, h: entry.contentRect.height }),
    );
    observer.observe(box.current!);
    return () => observer.disconnect();
  }, []);
  const all = [...visits, ...(before ?? [])].map((v) => v.stop);
  const latitudes = all.map((p) => p.lat),
    longitudes = all.map((p) => p.lng);
  const top = Math.max(...latitudes),
    bottom = Math.min(...latitudes);
  const east = Math.max(...longitudes),
    west = Math.min(...longitudes);
  const lat = center?.lat ?? (top + bottom) / 2;
  const lng = center?.lng ?? (east + west) / 2;
  const ratio = Math.max(0.01, Math.cos((lat * Math.PI) / 180));
  const unit =
    Math.max(
      1,
      Math.min(
        Math.max(80, w - 144) / Math.max(0.009, (east - west) * ratio),
        Math.max(60, h - 115) / Math.max(0.009, top - bottom),
      ),
    ) * zoom;
  const project = (lon: number, latitude: number) => ({
    x: w / 2 + (lon - lng) * unit * ratio,
    y: h / 2 + (lat - latitude) * unit,
  });
  const projectVisit = ({ stop: s }: Visit) => project(s.lng, s.lat);
  const points = visits.map(projectVisit);
  const labels = place(points, visits, w, h);
  const kyoto = lat > 34.88 && lat < 35.06 && lng > 135.62 && lng < 135.84;
  const path = (list: Visit[]) =>
    list
      .map(projectVisit)
      .map(({ x, y }) => x + "," + y)
      .join(" ");
  const scale = 10 ** Math.floor(Math.log10((95 * 111.2) / unit));
  const km = scale * ((scale * unit) / 111.2 < 28 ? 5 : (scale * unit) / 111.2 < 44 ? 2 : 1);
  return (
    <div className={"atlas" + (pin ? " pinning" : "")} ref={box}>
      <svg
        width="100%"
        height="100%"
        aria-label="North-up itinerary sketch"
        onPointerDown={(e) => {
          if (pin || !e.isPrimary || (e.target as Element).closest(".map-stop")) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          drag.current = { x: e.clientX, y: e.clientY, origin: { lat, lng } };
        }}
        onPointerMove={(e) => {
          const from = drag.current;
          if (!from || !e.isPrimary) return;
          setCenter({
            lat: clamp(from.origin.lat + (e.clientY - from.y) / unit, -90, 90),
            lng: clamp(from.origin.lng - (e.clientX - from.x) / (unit * ratio), -180, 180),
          });
        }}
        onLostPointerCapture={() => {
          drag.current = null;
        }}
        onClick={(e) => {
          if (!pin) return;
          const bounds = e.currentTarget.getBoundingClientRect();
          pin({
            lat: +clamp(lat - (e.clientY - bounds.top - h / 2) / unit, -90, 90).toFixed(5),
            lng: +clamp(
              lng + (e.clientX - bounds.left - w / 2) / (unit * ratio),
              -180,
              180,
            ).toFixed(5),
          });
        }}
      >
        <defs>
          <pattern
            id={id + "blocks"}
            width="78"
            height="65"
            patternUnits="userSpaceOnUse"
            patternTransform="rotate(-5)"
          >
            <rect width="78" height="65" fill="#e9e4d6" />
            <path
              d="M0 0H78V65H0Z M26 0V65 M48 0V65 M0 38H78"
              stroke="#faf7e9"
              strokeWidth="3"
              fill="none"
            />
            <path d="M12 0V38 M26 18H78 M0 54H48 M65 18V65" stroke="#f8f4e6" strokeWidth="1.2" />
            <path d="M29 22h15v12H29z M51 42h10v19H51z" fill="#dedaCA" />
          </pattern>
          <pattern id={id + "grid"} width="35" height="35" patternUnits="userSpaceOnUse">
            <path d="M0 35V0H35" stroke="#c5bfae" strokeWidth="1" fill="none" />
          </pattern>
        </defs>
        <rect width={w} height={h} fill={"url(#" + id + (kyoto ? "blocks" : "grid") + ")"} />
        {kyoto && <Kyoto project={project} showNames={unit > 10500} />}
        {before && (
          <polyline
            points={path(before)}
            fill="none"
            stroke="#a05b43"
            strokeWidth="3"
            strokeDasharray="7 6"
            opacity=".8"
          />
        )}
        <polyline
          points={path(visits)}
          fill="none"
          stroke="#fffaef"
          strokeWidth="8"
          strokeLinejoin="round"
        />
        {points.slice(1).map((p, i) => {
          const a = points[i];
          const angle = (Math.atan2(p.y - a.y, p.x - a.x) * 180) / Math.PI;
          return (
            <g key={i} stroke="#1a4162" strokeWidth="3.5">
              <line
                x1={a.x}
                y1={a.y}
                x2={p.x}
                y2={p.y}
                strokeDasharray={visits[i + 1].leg?.mode.startsWith("Walk") ? "2 6" : undefined}
                strokeLinecap="round"
              />
              {Math.hypot(p.x - a.x, p.y - a.y) > 65 && (
                <path
                  transform={
                    "translate(" +
                    (a.x + p.x) / 2 +
                    " " +
                    (a.y + p.y) / 2 +
                    ") rotate(" +
                    angle +
                    ")"
                  }
                  d="M-4 -5L3 0L-4 5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  fill="none"
                />
              )}
            </g>
          );
        })}
        {labels.map((p, i) => (
          <line
            key={i}
            x1={p.x}
            y1={p.y}
            x2={points[i].x}
            y2={points[i].y}
            stroke="#17344a"
            strokeWidth="1.5"
            strokeDasharray="3 2"
          />
        ))}
        {labels.map((p, i) => {
          const v = visits[i],
            selected = v.stop.id === active;
          const color = v.issues.length ? "#bf3a22" : v.stop.fixed ? "#923c28" : "#183957";
          return (
            <g
              key={v.stop.id}
              className="map-stop"
              role="button"
              aria-label={"Open " + v.stop.name}
              tabIndex={pin ? -1 : 0}
              onMouseEnter={() => hover(v.stop.id)}
              onMouseLeave={() => hover()}
              onClick={(e) => {
                if (!pin) {
                  e.stopPropagation();
                  choose(i);
                }
              }}
              onKeyDown={(e) => {
                if (!pin && e.key === "Enter") choose(i);
              }}
              transform={"translate(" + p.x + " " + p.y + ")"}
            >
              {p.label && (
                <>
                  <rect
                    x={p.dx}
                    y="-12"
                    rx="3"
                    width={p.width}
                    height="24"
                    fill={selected ? color : "#fffdf4"}
                    opacity=".96"
                  />
                  <text
                    x={p.dx + p.width / 2}
                    y="4"
                    textAnchor="middle"
                    fill={selected ? "white" : color}
                    fontWeight="650"
                    fontSize="12"
                  >
                    {p.label}
                  </text>
                </>
              )}
              {(selected || !!v.issues.length) && <circle r="22" fill={color} opacity=".24" />}
              <circle r={selected ? 17 : 14} fill={color} stroke="#fff9ea" strokeWidth="2.5" />
              <text y="4.5" fill="white" fontSize="13" fontWeight="bold" textAnchor="middle">
                {i + 1}
              </text>
            </g>
          );
        })}
        {draftPoint && (
          <circle
            cx={project(draftPoint.lng, draftPoint.lat).x}
            cy={project(draftPoint.lng, draftPoint.lat).y}
            r="8"
            fill="#df4421"
            stroke="white"
            strokeWidth="3"
          />
        )}
        <g transform="translate(24 29)" fill="#17334b">
          <text y="-8" textAnchor="middle" fontSize="10">
            N
          </text>
          <path d="M0 -5L6 13L0 9L-6 13Z" />
        </g>
        <g transform={"translate(16 " + (h - 17) + ")"} fill="#17334b">
          <path
            d={"M0 -5v5h" + (km * unit) / 111.2 + "v-5"}
            stroke="#17334b"
            fill="none"
            strokeWidth="2"
          />
          <text y="-9" fontSize="11">
            {km < 1 ? Math.round(km * 1000) + " m" : km + " km"}
          </text>
        </g>
      </svg>
      <div className="zoom">
        <button
          type="button"
          aria-label="Zoom in"
          disabled={zoom >= 8}
          onClick={() => {
            setZoom(zoom * 2);
            setCenter(visits.find((v) => v.stop.id === active)?.stop ?? center);
          }}
        >
          <Plus />
        </button>
        <button
          type="button"
          aria-label="Zoom out"
          disabled={zoom <= 0.125}
          onClick={() => setZoom(zoom / 2)}
        >
          <Minus />
        </button>
        <button
          type="button"
          aria-label="Fit day"
          onClick={() => {
            setZoom(1);
            setCenter(undefined);
          }}
        >
          <Crosshair />
        </button>
      </div>
    </div>
  );
}
