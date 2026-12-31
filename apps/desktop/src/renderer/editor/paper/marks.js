// From Paper Cuts. The same saved HTML must make the same squares on every visit.
(() => {
  const digits = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  const format = /^[0-9A-HJKMNP-TV-Z]{6}-[0-9A-HJKMNP-TV-Z]{2}-[0-9A-HJKMNP-TV-Z]{2}$/;
  function encode(number, length) {
    let encoded = "";
    for (let i = 0; i < length; i++, number >>>= 5) encoded = digits[number & 31] + encoded;
    return encoded;
  }

  // Bind each occurrence to its original position, note id and full text.
  // CRC-10 is a transcription check. A printed code grants no authority.
  function check(input) {
    let value = 0;
    for (const byte of new TextEncoder().encode(input)) {
      value ^= byte << 2;
      for (let i = 0; i < 8; i++) value = ((value << 1) ^ (value & 512 ? 0x233 : 0)) & 1023;
    }
    return encode(value, 2);
  }

  function makeDeck(returnId, texts) {
    const key = encode(parseInt(returnId.slice(0, 8), 16), 6);
    const slips = texts.map((text, index) => {
      const id = index + 1;
      const prefix = key + "-" + encode(id, 2);
      const code = prefix + "-" + check(prefix + "/" + texts.length + "/" + id + "/" + text);
      return { id, text, code };
    });
    return { key, slips };
  }

  function fail(reason, message) {
    return { ok: false, reason, message };
  }

  function readCodes(deck, input) {
    const index = new Map(deck.slips.map(({ code, id }) => [code, id]));
    const order = [];
    const seen = new Set();
    for (const raw of input.trim().split(/\s+/).filter(Boolean)) {
      const code = raw.toUpperCase();
      if (!format.test(code))
        return fail("invalid", "Check code " + (order.length + 1) + " against the print.");
      if (!code.startsWith(deck.key + "-")) {
        return fail(
          "foreign",
          "Found set " + code.slice(0, 6) + ". Use only set " + deck.key + ".",
        );
      }
      if (!index.has(code)) return fail("invalid", code + " does not match the printed set.");
      if (seen.has(code)) return fail("duplicate", "Found two copies of " + code + ". Remove one.");
      seen.add(code);
      order.push(index.get(code));
    }
    const missing = deck.slips.filter(({ code }) => !seen.has(code));
    if (missing.length) {
      return fail(
        "missing",
        "Read " +
          order.length +
          " of " +
          deck.slips.length +
          " slips. Missing " +
          missing
            .slice(0, 3)
            .map(({ code }) => code)
            .join(", ") +
          (missing.length > 3 ? "…" : "."),
      );
    }
    return { ok: true, order };
  }

  // 12 cells across. A solid frame, a white moat, then 50 payload bits
  // interleaved with 14 fixed bits so a rotated or mirrored slip fails.
  const layout = [
    "11....00",
    "11....00",
    "........",
    "........",
    "........",
    "........",
    "10.....1",
    "01.....0",
  ].join("");

  function cells(code) {
    if (!format.test(code)) throw new Error("Invalid print code.");
    let bits = "";
    for (const c of code.replaceAll("-", ""))
      bits += digits.indexOf(c).toString(2).padStart(5, "0");
    const grid = new Uint8Array(144);
    let next = 0;
    for (let y = 0; y < 12; y++) {
      for (let x = 0; x < 12; x++) {
        const edge = Math.min(x, y, 11 - x, 11 - y);
        const tile = layout[(y - 2) * 8 + x - 2];
        grid[y * 12 + x] = edge < 2 ? 1 - edge : Number(tile === "." ? bits[next++] : tile);
      }
    }
    return grid;
  }

  function decodeCells(grid) {
    let bits = "";
    for (let i = 0; i < layout.length; i++) {
      const bit = grid[(2 + (i >> 3)) * 12 + 2 + (i & 7)];
      if (layout[i] === ".") bits += bit;
      else if (bit !== Number(layout[i])) return null;
    }
    let code = "";
    for (let i = 0; i < 50; i += 5) {
      if (i === 30 || i === 40) code += "-";
      code += digits[parseInt(bits.slice(i, i + 5), 2)];
    }
    return code;
  }

  function markerSvg(code) {
    const grid = cells(code);
    let path = "";
    for (let i = 0; i < grid.length; i++) {
      if (grid[i]) path += "M" + (1 + (i % 12)) + " " + (1 + Math.floor(i / 12)) + "h1v1h-1z";
    }
    return (
      '<svg xmlns="http://www.w3.org/2000/svg" width="22mm" height="22mm" viewBox="0 0 14 14" aria-hidden="true">' +
      '<rect width="14" height="14" fill="white"/><path fill="black" d="' +
      path +
      '"/></svg>'
    );
  }

  globalThis.PaperCuts = { makeDeck, readCodes, markerSvg, decodeCells, fail };
})();
