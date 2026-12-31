(() => {
  const { decodeCells, fail, readCodes } = globalThis.PaperCuts;
  const maxPixels = 16_777_216;

  // Local paper whites let the same picture contain both sunlit and shaded slips.
  // Thresholding only finds the frames. Payload decisions use original luminance.
  function separate({ data, width, height }) {
    const tile = Math.max(24, Math.ceil(Math.min(width, height) / 16));
    const cols = Math.ceil(width / tile);
    const rows = Math.ceil(height / tile);
    const whites = new Uint8Array(cols * rows);
    const gray = new Uint8Array(width * height);
    const ink = new Uint8Array(gray.length);
    for (let y = 0, i = 0; y < height; y++) {
      const row = Math.floor(y / tile) * cols;
      for (let x = 0; x < width; x++, i++) {
        const j = i * 4;
        const tone = (data[j] + 2 * data[j + 1] + data[j + 2]) / 4;
        const value = 255 - ((255 - tone) * data[j + 3]) / 255;
        gray[i] = value;
        const slot = row + Math.floor(x / tile);
        if (value > whites[slot]) whites[slot] = value;
      }
    }
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        let white = 0;
        for (let j = Math.max(r - 1, 0); j <= Math.min(r + 1, rows - 1); j++) {
          for (let i = Math.max(c - 1, 0); i <= Math.min(c + 1, cols - 1); i++) {
            white = Math.max(white, whites[j * cols + i]);
          }
        }
        for (let y = r * tile; y < Math.min((r + 1) * tile, height); y++) {
          const end = y * width + Math.min((c + 1) * tile, width);
          for (let k = y * width + c * tile; k < end; k++) ink[k] = gray[k] < 0.62 * white;
        }
      }
    }
    return { gray, ink };
  }

  // Flood each connected ink region once. The white moat keeps words and
  // payload cells separate from the frame. Save its four diagonal extremes.
  function* frames(ink, width) {
    const queue = new Int32Array(ink.length);
    for (let start = 0; start < ink.length; start++) {
      if (!ink[start]) continue;
      queue[0] = start;
      ink[start] = 0;
      let count = 1;
      let left = width,
        right = 0,
        bottom = 0;
      const top = Math.floor(start / width);
      const corners = [null, null, null, null];
      let nw = Infinity,
        ne = -Infinity,
        se = -Infinity,
        sw = Infinity;
      for (let i = 0; i < count; i++) {
        const p = queue[i];
        const x = p % width;
        const y = (p - x) / width;
        if (x < left) left = x;
        if (x > right) right = x;
        if (y > bottom) bottom = y;
        if (x + y < nw) {
          nw = x + y;
          corners[0] = { x, y };
        }
        if (x - y > ne) {
          ne = x - y;
          corners[1] = { x, y };
        }
        if (x + y > se) {
          se = x + y;
          corners[2] = { x, y };
        }
        if (x - y < sw) {
          sw = x - y;
          corners[3] = { x, y };
        }
        if (x && ink[p - 1]) {
          ink[p - 1] = 0;
          queue[count++] = p - 1;
        }
        if (x + 1 < width && ink[p + 1]) {
          ink[p + 1] = 0;
          queue[count++] = p + 1;
        }
        if (ink[p - width]) {
          ink[p - width] = 0;
          queue[count++] = p - width;
        }
        if (ink[p + width]) {
          ink[p + width] = 0;
          queue[count++] = p + width;
        }
      }
      const w = right - left + 1,
        h = bottom - top + 1;
      const fill = count / (w * h);
      if (Math.min(w, h) >= 24 && w / h > 0.5 && w / h < 2 && fill > 0.1 && fill < 0.58) {
        yield corners;
      }
    }
  }

  // Map a unit square onto the four measured frame corners. Projective
  // division handles keystone independently on each piece of paper.
  function project([a, b, c, d]) {
    const dx = a.x - b.x + c.x - d.x,
      dy = a.y - b.y + c.y - d.y;
    const bx = b.x - c.x,
      by = b.y - c.y,
      ex = d.x - c.x,
      ey = d.y - c.y;
    const determinant = bx * ey - by * ex;
    if (Math.abs(determinant) < 1) return null;
    const g = (dx * ey - dy * ex) / determinant;
    const h = (dy * bx - dx * by) / determinant;
    if (Math.min(1 + g, 1 + h, 1 + g + h) <= 0) return null;
    const ux = (1 + g) * b.x - a.x,
      uy = (1 + g) * b.y - a.y;
    const vx = (1 + h) * d.x - a.x,
      vy = (1 + h) * d.y - a.y;
    function point(u, v) {
      const scale = 1 + g * u + h * v;
      return { x: (a.x + ux * u + vx * v) / scale, y: (a.y + uy * u + vy * v) / scale };
    }
    return point;
  }

  function inspect(corners, gray, width) {
    // Flood fill reports centres of ink pixels. Move out to the physical
    // boundary, allowing for a slightly rounded corner after camera blur.
    const map = project(
      corners.map(({ x, y }, i) => ({
        x: x + (i === 0 || i === 3 ? -0.7 : 0.7),
        y: y + (i < 2 ? -0.7 : 0.7),
      })),
    );
    if (!map) return null;
    const samples = new Float32Array(144);
    let black = 0,
      white = 0;
    for (let y = 0; y < 12; y++) {
      for (let x = 0; x < 12; x++) {
        let sum = 0;
        for (const i of [-0.14, 0.14]) {
          for (const j of [-0.14, 0.14]) {
            const point = map((x + 0.5 + i) / 12, (y + 0.5 + j) / 12);
            sum += gray[Math.round(point.y) * width + Math.round(point.x)];
          }
        }
        const edge = Math.min(x, y, 11 - x, 11 - y);
        samples[y * 12 + x] = sum / 4;
        if (edge === 0) black += sum / (4 * 44);
        if (edge === 1) white += sum / (4 * 36);
      }
    }
    const contrast = white - black;
    if (contrast < 45) return null;
    const grid = new Uint8Array(144);
    let misses = 0,
      faint = false;
    for (let i = 0; i < samples.length; i++) {
      const x = i % 12,
        y = Math.floor(i / 12);
      const edge = Math.min(x, y, 11 - x, 11 - y);
      const tone = (samples[i] - black) / contrast;
      grid[i] = tone < 0.5;
      if (edge < 2 && grid[i] !== 1 - edge) misses++;
      if (edge >= 2 && Math.abs(tone - 0.5) < 0.12) faint = true;
    }
    // A plausible but damaged marker must block the entire read, including
    // when all expected codes are also visible somewhere else.
    if (misses > 9) return null;
    const code = misses || faint ? null : decodeCells(grid);
    const [a, b, c, d] = corners;
    const w = (b.x - a.x + c.x - d.x) / 2;
    const h = (c.y - b.y + d.y - a.y) / 2;
    const slope = (d.x - a.x + c.x - b.x) / (2 * h);
    return { code, corners, ...map(0.5, 0.5), w, h, slope };
  }

  function oneColumn(marks) {
    // A small overall camera roll is fine. Side-by-side slips or overlapping
    // rows have no single reading order, even if every code matches.
    const slopes = marks.map((m) => m.slope).sort((a, b) => a - b);
    const slope = slopes[Math.floor(slopes.length / 2)];
    // After correcting for roll, a single vertical line must cross every
    // square. Adjacent pairs alone can form a staircase between columns.
    let left = -Infinity,
      right = Infinity;
    for (let i = 0; i < marks.length; i++) {
      const m = marks[i];
      if (Math.abs(m.slope) > 0.55 || Math.abs(m.slope - slope) > 0.35) return false;
      const x = m.x - slope * m.y;
      left = Math.max(left, x - m.w / 2);
      right = Math.min(right, x + m.w / 2);
      if (left >= right) return false;
      if (!i) continue;
      const prev = marks[i - 1];
      const gap = m.y - prev.y;
      if (gap < 0.55 * (m.h + prev.h)) return false;
    }
    return true;
  }

  function readPhoto(deck, image) {
    const { width, height, data } = image;
    if (
      !Number.isSafeInteger(width) ||
      !Number.isSafeInteger(height) ||
      width < 1 ||
      height < 1 ||
      data?.length !== width * height * 4
    ) {
      return fail("image", "Select a nonempty RGBA image.");
    }
    if (width * height > maxPixels) {
      return fail(
        "image",
        "Reduce this " + width * height + " pixel photo to " + maxPixels + " pixels or less.",
      );
    }
    const { gray, ink } = separate(image);
    const marks = [],
      uncertain = [];
    for (const corners of frames(ink, width)) {
      const mark = inspect(corners, gray, width);
      if (!mark) continue;
      (mark.code ? marks : uncertain).push(mark);
    }
    // A dark table can form a large ring around a stack of white slips.
    // A physical marker cannot contain another entire, readable marker.
    for (const box of uncertain) {
      const surrounds = marks.some(
        (m) => Math.abs(m.x - box.x) + m.w < box.w / 2 && Math.abs(m.y - box.y) + m.h < box.h / 2,
      );
      if (!surrounds)
        return fail(
          "unclear",
          "A square is unclear or turned. Lay the slips upright in even light, or type their codes.",
        );
    }
    marks.sort((a, b) => a.y - b.y);
    const result = readCodes(deck, marks.map(({ code }) => code).join(" "));
    if (!result.ok) return result;
    if (!oneColumn(marks)) {
      return fail(
        "ambiguous",
        "Line up the squares in one upright column with space between rows.",
      );
    }
    return { ...result, marks: marks.map(({ corners }) => corners) };
  }

  Object.assign(globalThis.PaperCuts, { readPhoto });
})();
