// Runs only in the saved HTML. Starting another read retires the previous
// proposal immediately, even when its image is still being decoded.
(() => {
  const { makeDeck, markerSvg, readCodes, readPhoto } = globalThis.PaperCuts;
  const get = (id) => document.getElementById(id);
  const { id, format } = document.querySelector("main").dataset;
  const rows = [...get("slips").children];
  const words = rows.map((row) => row.querySelector("p").textContent);
  const deck = makeDeck(id, words);
  const codes = get("codes");
  const save = get("save");
  const status = document.querySelector('[role="status"]');
  const photo = document.querySelector("canvas");
  const manual = document.querySelector("details");
  const stamps = new Map();
  let reading = 0;
  let order;

  function begin() {
    order = undefined;
    save.disabled = true;
    get("review").hidden = true;
    get("order").replaceChildren();
    get("saved").textContent = "";
    status.textContent = "";
    photo.hidden = true;
    photo.width = photo.height = 1;
    const picked = new Set(codes.value.toUpperCase().split(/\s+/));
    for (const [code, stamp] of stamps) {
      const pressed = String(picked.has(code));
      if (stamp.getAttribute("aria-pressed") !== pressed)
        stamp.setAttribute("aria-pressed", pressed);
    }
    return ++reading;
  }

  function show(result) {
    if (!result.ok) {
      status.textContent = result.message;
      return;
    }
    order = result.order;
    const same = order.every((number, i) => number === i + 1);
    status.textContent = same
      ? "Every slip matched. This is the original order."
      : "All " + order.length + " slips matched. Check the order before you save.";
    get("order").replaceChildren(
      ...order.map((number, i) => {
        const row = document.createElement("li");
        const from = document.createElement("span");
        from.textContent = number + " → " + (i + 1);
        const words = document.createElement("p");
        words.dir = "auto";
        words.textContent = deck.slips[number - 1].text;
        row.append(from, words);
        return row;
      }),
    );
    get("review").hidden = false;
    save.disabled = same;
  }

  function check() {
    begin();
    show(readCodes(deck, codes.value));
  }
  codes.oninput = begin;
  get("check").onclick = check;
  get("undo").onclick = () => {
    codes.value = codes.value.trim().split(/\s+/).slice(0, -1).join(" ");
    begin();
    codes.focus();
  };
  get("clear").onclick = () => {
    codes.value = "";
    begin();
    codes.focus();
  };

  deck.slips.forEach(({ code, id }, i) => {
    const stamp = document.createElement("button");
    stamps.set(code, stamp);
    stamp.setAttribute("aria-label", "Slip " + id);
    stamp.setAttribute("aria-pressed", "false");
    const mark = document.createElement("img");
    mark.src = "data:image/svg+xml," + encodeURIComponent(markerSvg(code));
    mark.alt = "";
    const label = document.createElement("b");
    label.textContent = id;
    stamp.append(mark, label, code);
    stamp.onclick = () => {
      const entries = codes.value.toUpperCase().split(/\s+/).filter(Boolean);
      const at = entries.indexOf(code);
      if (at < 0) entries.push(code);
      else entries.splice(at, 1);
      codes.value = entries.join(" ");
      if (entries.length >= rows.length || new Set(entries).size !== entries.length) {
        check();
        status.scrollIntoView({ block: "nearest" });
      } else {
        begin();
        status.textContent = entries.length + " of " + rows.length + " slips. Tap the next one.";
      }
    };
    rows[i].prepend(stamp);
  });

  get("print").onclick = () => {
    document.body.classList.add("measuring");
    const tall = rows.find((row) => row.offsetHeight > (240 * 96) / 25.4);
    const mm = tall && Math.ceil((tall.offsetHeight * 25.4) / 96);
    document.body.classList.remove("measuring");
    if (tall) {
      status.textContent =
        "Slip " +
        (rows.indexOf(tall) + 1) +
        " measures " +
        mm +
        " mm. Split it below 240 mm in dohc and save a fresh copy.";
      return;
    }
    window.print();
  };

  get("choose").onclick = () => get("file").click();
  get("file").onchange = async (event) => {
    const file = event.target.files[0];
    event.target.value = "";
    if (!file) return;
    codes.value = "";
    manual.open = false;
    const ticket = begin();
    status.textContent = "Reading the squares…";
    try {
      if (!["image/jpeg", "image/png", "image/webp"].includes(file.type))
        throw Error("Choose a JPEG, PNG or WebP photo.");
      const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
      try {
        if (ticket !== reading) return;
        const scale = Math.min(1, 3500 / Math.max(bitmap.width, bitmap.height));
        photo.width = Math.max(1, Math.round(bitmap.width * scale));
        photo.height = Math.max(1, Math.round(bitmap.height * scale));
        const ctx = photo.getContext("2d");
        ctx.drawImage(bitmap, 0, 0, photo.width, photo.height);
        const result = readPhoto(deck, ctx.getImageData(0, 0, photo.width, photo.height));
        photo.hidden = false;
        if (result.ok) {
          const size = Math.max(10, photo.width / 36);
          ctx.lineWidth = Math.max(2, size / 7);
          ctx.strokeStyle = "#19bc97";
          ctx.font = "bold " + size + "px system-ui";
          ctx.fillStyle = "#00604e";
          result.marks.forEach((corners, i) => {
            ctx.beginPath();
            for (const point of corners) ctx.lineTo(point.x, point.y);
            ctx.closePath();
            ctx.stroke();
            ctx.fillText(i + 1, corners[1].x + size / 4, corners[1].y + size);
          });
        }
        show(result);
      } finally {
        bitmap.close();
      }
    } catch (error) {
      if (ticket === reading) status.textContent = "Couldn’t read this photo. " + error.message;
    }
  };

  save.onclick = async () => {
    if (!order || save.disabled) return;
    const ticket = reading;
    save.disabled = true;
    try {
      const data = await orderText(format, id, words, order);
      if (ticket !== reading) return;
      const link = document.createElement("a");
      link.download = "Paper-" + deck.key + ".order.txt";
      link.href = URL.createObjectURL(new Blob([data], { type: "text/plain" }));
      setTimeout(() => URL.revokeObjectURL(link.href), 30000);
      link.click();
      get("saved").textContent = "Look for " + link.download + " in your downloads.";
    } catch {
      if (ticket === reading)
        get("saved").textContent =
          "Couldn’t save. Open this HTML in a browser that supports local downloads and Web Crypto.";
    } finally {
      if (ticket === reading) save.disabled = false;
    }
  };
  get("set").textContent = rows.length + " slips · " + deck.key;
  get("tools").hidden = get("table").hidden = false;
})();
