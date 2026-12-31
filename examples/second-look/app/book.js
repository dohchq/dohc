import { chars, number, tidy } from "./notes.js";

// Face up, with the top row upside down. The cut runs between the two
// middle columns of each row. The cover's spine touches the back cover.
export const sheet = [4, 3, 2, 1, 5, 6, 7, 0];
export const palette = {
  Ember: ["#fff5d9", "#f8bd6d", "#e44825", "#8d4339", "#233047"],
  Lagoon: ["#fcf6dc", "#b6dbc9", "#f07d30", "#347679", "#083b49"],
  Orchid: ["#ffefd8", "#f9bdaf", "#d84063", "#874a74", "#332544"],
};

function svg(tag, attrs, content) {
  const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, value);
  if (content !== undefined) el.textContent = content;
  return el;
}

// Draw the same coastline from the same edition, even after a round trip
// through Markdown. Only visible text contributes to the drawing.
export function landscape(book) {
  const text = tidy(book.title) + book.pages.map((p) => tidy(p.text)).join("|");
  let n = 0;
  for (const c of text) n = (Math.imul(n, 31) + c.codePointAt(0)) >>> 0;
  return (n % 997) / 997;
}

function coast(root, colors, seed, index, top) {
  const [paper, light, sun, middle, dark] = colors;
  const height = 340 - top;
  const size = height / 190;
  const scene = svg("g", { transform: `translate(0,${top}) scale(1,${size})` });
  root.append(scene);
  const path = (d, fill) => scene.append(svg("path", { d, fill }));
  const x = index > 0 && index < 7 ? 39 + (index - 1) * 32 : 78 + seed * 84;
  const y = index === 0 ? 56 : 45 + Math.abs(index - 3.5) * 9;
  const r = index === 0 ? 49 : 32;
  scene.append(svg("ellipse", { cx: x, cy: y, rx: r * size, ry: r, fill: sun }));
  for (let j = 0; j < 5; j++) {
    const w = 14 + 21 * Math.cos(j * 3.4 + seed);
    path(`M${x - 12 + w} ${y + 2 + 6 * j}h45l-43 1.6Z`, paper);
  }

  // Parallel ridges, a flock and the ferry in the foreground. Each ridge
  // continues into the next interior page when the six are placed in a row.
  for (let layer = 0; layer < 3; layer++) {
    function ridge(u) {
      const t = u + (index - 1) * 240 + 180 * layer + 772 * seed;
      return Math.round(
        82 + 17 * layer + 16 * Math.sin(t / 37) + 6 * Math.cos(t / 19) + 2 * Math.sin(t / 4),
      );
    }
    let hills = "";
    let trees = "";
    for (let u = 0; u <= 240; u += 3) {
      const h = ridge(u);
      hills += `${u},${h} `;
      if (layer === 2 && h < 110) {
        const tip = 5 + Math.round(8 * (1 + Math.sin(u * 17)));
        trees += `M${u - 4} ${h + 5}l4 -${tip} 4 ${tip}Z`;
      }
    }
    const ink = [light, middle, dark][layer];
    path(`M0 134L${hills}L240 134Z${trees}`, ink);
  }
  const side = x < 120 ? 145 : 28;
  for (let i = 0; i < 4; i++) {
    const a = side + i * 16;
    const b = 26 + 10 * Math.sin(i + index + seed * 4);
    path(`M${a} ${b}q4 -1 7 2q1 -4 7 -5q-5 3 -6 8q-5 -4 -8 -5Z`, dark);
  }
  path("M0 130H240V190H0Z", dark);
  let water = "";
  for (let i = 0; i < 80; i++) {
    const left = Math.round(114 + 125 * Math.sin(i * 3.41 + seed * 6));
    const h = 130 + ((i * 7) % 59);
    water += `M${left} ${h}h${4 + (i % 21)}l-8 0.8Z`;
  }
  path(water, light);
  for (let i = 0; i < 12; i++) {
    const w = 46 - 3 * i;
    path(`M${x - w / 2 + 7 * Math.sin(i)} ${130 + i * 4}h${w}l-7 2h-${w}Z`, sun);
  }
  const ferry = x < 120 ? 164 : 57;
  if (colors === palette.Orchid) {
    // Flowers on the near bank, growing out of the lower trim.
    for (let i = 0; i < 12; i++) {
      const u = 9 + i * 20;
      const h = Math.round(35 + 14 * Math.sin(i * 13 + seed * 80 + index));
      const bloom = svg("g", { transform: `translate(${u},${190 - h})` });
      bloom.append(
        svg("path", { d: "M0 0Q-3 38 2 53L4 53Q0 42 0 22Q8 21 9 11Q1 13 0 21Z", fill: paper }),
      );
      for (let k = 0; k < 5; k++) {
        bloom.append(
          svg("ellipse", {
            cy: -5,
            rx: 3,
            ry: 5,
            fill: i % 3 ? light : sun,
            transform: `rotate(${k * 72 + i * 11})`,
          }),
        );
      }
      bloom.append(svg("circle", { r: 2.6, fill: dark }));
      scene.append(bloom);
    }
  } else if (colors === palette.Lagoon) {
    const mast = ferry + 13;
    path(`M${mast} 111v34h-17Z M${mast + 3} 123v22h12Z M${mast - 21} 148h39l-8 7h-26Z`, paper);
  } else {
    path(`M${ferry} 149h31l-5 5h-21ZM${ferry + 5} 148v-5h17v5Z`, paper);
    path(`M${ferry + 9} 144h3v2h-3ZM${ferry + 14} 144h3v2h-3Z`, dark);
  }
}

const face = "Georgia, 'Times New Roman', serif";
const measure = document.createElement("canvas").getContext("2d");

function wrap(text, width, allowBreak) {
  const lines = [];
  let line = "";
  for (const word of text.split(" ")) {
    const next = line ? `${line} ${word}` : word;
    if (measure.measureText(next).width <= width) {
      line = next;
      continue;
    }
    if (line) lines.push(line);
    if (measure.measureText(word).width <= width) {
      line = word;
      continue;
    }
    if (!allowBreak) return null;
    line = "";
    for (const c of chars(word)) {
      if (line && measure.measureText(line + c).width > width) {
        lines.push(line);
        line = "";
      }
      line += c;
    }
  }
  if (line) lines.push(line);
  return lines;
}

// Fit before printing. The SVG scales as one unit, so print and preview
// have identical line breaks even in a narrow widget.
function typeset(root, text, top, bottom, cover = false) {
  if (!text) return;
  let size = cover ? 49 : 27;
  let lines;
  for (; size > 6; size--) {
    measure.font = `${cover ? "bold " : ""}${size}px ${face}`;
    lines = wrap(text, 194, size <= (cover ? 20 : 14));
    if (lines && lines.length * size * 1.2 <= bottom - top) break;
  }
  const first = (top + bottom) / 2 - (lines.length - 1) * size * 0.6 + size * 0.32;
  for (const [i, line] of lines.entries()) {
    root.append(
      svg(
        "text",
        {
          x: 120,
          y: first + i * size * 1.2,
          "font-family": face,
          "font-size": size,
          "font-weight": cover ? "bold" : "normal",
          "text-anchor": "middle",
          "unicode-bidi": "plaintext",
        },
        line,
      ),
    );
  }
}

function small(root, label, x, y, anchor = "middle") {
  root.append(
    svg(
      "text",
      {
        x,
        y,
        "font-family": "system-ui, sans-serif",
        "font-weight": 650,
        "font-size": 11,
        "letter-spacing": 1,
        "text-anchor": anchor,
      },
      label,
    ),
  );
}

export function label(index) {
  if (index === 0) return "Cover";
  if (index === 7) return "Back cover";
  return `Page ${index}`;
}

export function renderPage(book, index, seed = landscape(book)) {
  const colors = palette[book.ink];
  const [paper, , accent, , ink] = colors;
  const root = svg("svg", { viewBox: "0 0 240 340", fill: ink, "aria-hidden": "true" });
  root.append(svg("rect", { width: 240, height: 340, fill: paper }));
  const title = tidy(book.title);
  const page = book.pages[index - 1];
  if (page) {
    const text = tidy(page.text);
    small(root, number(index), 19, 30, "start");
    if (text && book.dates && page.date) small(root, page.date, 221, 30, "end");
    root.append(svg("path", { d: "M19 40h202v1H19Z", fill: accent }));
    typeset(root, text, 52, 213);
    coast(root, colors, seed, index, text ? 219 : 94);
  } else {
    root.append(
      svg("path", {
        d: "M44 30h61v1H44Zm91 0h61v1h-61ZM120 19l2 9 8 2-8 2-2 10-2-10-8-2 8-2Z",
        fill: accent,
      }),
    );
    if (index === 0) typeset(root, title, 43, 144, true);
    else {
      typeset(root, tidy(book.dedication), 51, 178);
      small(root, "SECOND LOOK", 120, 203);
    }
    coast(root, colors, seed, index, index === 0 ? 148 : 215);
  }
  return root;
}
