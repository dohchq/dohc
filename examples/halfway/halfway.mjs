export async function startHalfway(envelope) {
  const get = (id) => document.getElementById(id);
  const program = document.currentScript.textContent;
  const policy = document.querySelector("meta[http-equiv]").content;
  const template = get("paper").innerHTML;
  document.body.append(get("paper").content);

  const card = get("postcard");
  const paper = card.getContext("2d", { alpha: false });
  const surface = get("surface");
  const time = get("time");
  const zoom = get("zoom");
  const caption = get("caption");
  const file = get("file");
  const error = get("error");
  const status = get("status");
  const night = get("midnight");
  const day = get("sunrise");
  const main = document.querySelector("main");

  // A half is an opaque print, in exactly the same pixels as the finished PNG.
  const width = 1104;
  const height = 1656;
  const rim = (365 / 900) * height;
  const crop = document.createElement("canvas");
  crop.width = width;
  crop.height = height;
  const ink = crop.getContext("2d", { alpha: false });
  const friend = new Image();
  let gift;
  try {
    gift = JSON.parse(get("half").textContent);
    if (gift) {
      if (
        !["left", "right"].includes(gift.side) ||
        typeof gift.caption !== "string" ||
        gift.caption.length > caption.maxLength ||
        !gift.image.startsWith("data:image/png;base64,")
      )
        throw new Error();
      friend.src = gift.image;
      await friend.decode();
      if (friend.width !== width || friend.height !== height) throw new Error();
    }
    await Promise.all([night.decode(), day.decode()]);
  } catch {
    error.textContent = "The picture couldn’t open. Ask for a fresh copy of the HTML file.";
    return;
  }

  const left = gift?.side !== "left";
  const side = left ? "left" : "right";
  const other = left ? "right" : "left";
  const clamp = (x, min, max) => Math.max(min, Math.min(max, x));
  let photo;
  let view;
  let baseWidth;
  let loadNumber = 0;

  function printPhoto() {
    ink.fillStyle = "#fff8e5";
    ink.fillRect(0, 0, width, height);
    ink.save();
    if (view.flip) {
      ink.translate(width, 0);
      ink.scale(-1, 1);
    }
    const { x, y, w, h } = view;
    ink.drawImage(photo, view.flip ? width - x - w : x, y, w, h);
    ink.restore();
  }

  function letter(text, x, max) {
    paper.font = "italic 80px Georgia, serif";
    paper.textAlign = "center";
    paper.textBaseline = "middle";
    paper.fillStyle = "#202747";
    paper.fillText(text, x, 1826, max);
  }

  // The flower on the cups, stamped between two handwritten lines.
  function flower(x) {
    paper.save();
    paper.translate(x, 1824);
    paper.fillStyle = "#cb4028";
    for (let i = 0; i < 5; i++) {
      paper.rotate((Math.PI * 2) / 5);
      paper.beginPath();
      paper.ellipse(0, -21, 16, 25, 0, 0, Math.PI * 2);
      paper.fill();
    }
    paper.fillStyle = "#ffc654";
    paper.beginPath();
    paper.arc(0, 0, 11, 0, Math.PI * 2);
    paper.fill();
    paper.restore();
  }

  function draw() {
    paper.fillStyle = "#fffdf5";
    paper.fillRect(0, 0, card.width, card.height);
    const demo = !photo && !gift;
    const split = demo ? Math.round(2 * width * (1 - time.valueAsNumber / 100)) : width;
    paper.save();
    paper.translate(96, 72);
    if (!photo || !gift) {
      paper.drawImage(day, 0, 0, width * 2, height);
      paper.save();
      paper.beginPath();
      paper.rect(0, 0, split, height);
      paper.clip();
      paper.drawImage(night, 0, 0, width * 2, height);
      paper.restore();
    }
    if (gift) paper.drawImage(friend, left ? width : 0, 0);
    if (photo) {
      printPhoto();
      paper.drawImage(crop, left ? 0 : width, 0);
    }
    paper.restore();
    if (demo) {
      const line =
        split > width
          ? "I close the shop at midnight."
          : split < width
            ? "My brother opens at sunrise."
            : "One for Ma, together at last.";
      letter(line, 1200, width * 1.6);
      flower(224);
      flower(2176);
      time.setAttribute("aria-valuetext", time.value + "%. " + line);
      card.ariaLabel =
        split === width
          ? "Tess and Jun raise their cups across a noodle shop counter. The steam makes a heart."
          : split > width
            ? "Tess raises her cup at midnight as the cat sleeps."
            : "Jun raises his cup at sunrise. The cat is waking up.";
    } else {
      const mine = caption.value;
      const theirs = gift?.caption || "";
      letter(mine, left ? 648 : 1752, 990);
      letter(theirs, left ? 1752 : 648, 990);
      flower(1200);
      card.ariaLabel = [
        photo ? "Your photo on the " + side : "Add your photo on the " + side,
        mine,
        gift ? "Their photo on the " + other : "Jun raising a cup",
        theirs,
      ]
        .filter(Boolean)
        .join(". ");
    }
  }

  function clink() {
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    get("clink").animate(
      [
        { scale: "0.5", opacity: 0 },
        { scale: "1", opacity: 1, offset: 0.34 },
        { scale: "1.25", opacity: 0 },
      ],
      520,
    );
  }

  let together = true;
  function showTime(value) {
    time.valueAsNumber = clamp(value, 0, 100);
    const centered = time.valueAsNumber === 50;
    if (centered && !together) clink();
    together = centered;
    get("story").textContent = centered
      ? "Slide the picture through time."
      : "Tap the picture to bring them together.";
    draw();
  }
  time.oninput = () => showTime(time.valueAsNumber);
  time.onpointerup = () => {
    if (Math.abs(time.valueAsNumber - 50) <= 4) showTime(50);
  };
  get("night").onclick = () => showTime(0);
  get("day").onclick = () => showTime(100);

  function stage() {
    const editing = !!photo;
    const demo = !editing && !gift;
    main.toggleAttribute("data-edit", editing);
    if (demo) delete main.dataset.side;
    else main.dataset.side = side;
    if (demo) {
      together = true;
      time.value = "50";
      surface.removeAttribute("role");
      surface.removeAttribute("tabindex");
      surface.removeAttribute("aria-label");
      get("story").textContent = "Slide the picture through time.";
    } else {
      surface.setAttribute("role", editing ? "group" : "button");
      surface.tabIndex = 0;
      surface.ariaLabel = editing
        ? "Position your photo on the " + side
        : "Add a photo on the " + side;
    }
    get("start").hidden = editing;
    get("local").hidden = editing;
    get("edit").hidden = !editing;
    get("tools").hidden = !editing;
    get("keys").hidden = !editing;
    get("times").hidden = !demo;
    get("story").hidden = !demo;
    get("message").textContent = gift?.caption || "";
    get("message").hidden = editing;
    if (editing) {
      surface.setAttribute("aria-describedby", "keys");
      get("intro").textContent = "Tap your cup’s rim to meet theirs. Drag to adjust.";
    } else {
      surface.removeAttribute("aria-describedby");
      get("intro").textContent = gift
        ? "Raise a cup to the " + other + ". Add your photo and send the portrait back."
        : "Raise a cup to the right. Send your half to a friend. They’ll add theirs and send the picture back.";
    }
    draw();
  }

  if (gift) {
    get("invite").textContent = "Pass my half on";
    get("keep").textContent = "Save our PNG";
    get("keep").className = "primary";
    get("invite").className = "";
    get("actions").prepend(get("keep"));
    get("scope").textContent =
      "The PNG keeps both sides. A new invitation carries only your crop and caption.";
  } else {
    get("scope").textContent =
      "Only your visible crop and caption go in the invitation. The PNG keeps you and Jun.";
  }
  get("choose").disabled = false;
  stage();

  function clearMessage() {
    status.textContent = "";
    error.textContent = "";
  }
  function place(x, y, w, h) {
    clearMessage();
    view = {
      x: clamp(x, width - w, 0),
      y: clamp(y, height - h, 0),
      w,
      h,
      flip: view?.flip ?? false,
    };
    zoom.value = Math.round((w / baseWidth) * 100);
    zoom.setAttribute("aria-valuetext", zoom.value + "%");
    draw();
  }

  function reset() {
    view = null;
    get("flip").setAttribute("aria-pressed", "false");
    const scale = Math.max(width / photo.width, height / photo.height);
    baseWidth = photo.width * scale;
    const baseHeight = photo.height * scale;
    place((width - baseWidth) / 2, (height - baseHeight) / 2, baseWidth, baseHeight);
  }

  // Keep a chosen point of the photo under the fingers as their distance changes.
  function move(from, to, factor = 1) {
    const ratio = clamp(view.w * factor, baseWidth, baseWidth * 5) / view.w;
    place(
      to.x - (from.x - view.x) * ratio,
      to.y - (from.y - view.y) * ratio,
      view.w * ratio,
      view.h * ratio,
    );
  }

  function meet(point) {
    const target = { x: left ? width : 0, y: rim };
    const px = point.x - view.x;
    const py = point.y - view.y;
    // Zoom only as far as needed to cover the paper on all three exposed edges.
    const factor = Math.max(
      1,
      width / (left ? px : view.w - px),
      rim / py,
      (height - rim) / (view.h - py),
    );
    if (factor * view.w > 5 * baseWidth + 1) {
      status.textContent =
        "That point is near an edge. Try flipping the photo or picking a spot closer to the middle.";
    } else {
      move(point, target, factor);
      clink();
    }
  }

  function zoomBy(factor) {
    const center = { x: width / 2, y: height / 2 };
    move(center, center, factor);
  }
  zoom.oninput = () => zoomBy((baseWidth * zoom.valueAsNumber) / (100 * view.w));
  get("bigger").onclick = () => zoomBy(1.15);
  get("smaller").onclick = () => zoomBy(1 / 1.15);
  get("reset").onclick = reset;
  get("flip").onclick = () => {
    view.flip = !view.flip;
    get("flip").setAttribute("aria-pressed", String(view.flip));
    place(width - view.w - view.x, view.y, view.w, view.h);
  };
  caption.oninput = () => {
    clearMessage();
    draw();
  };
  surface.onkeydown = (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (!photo) {
      if (gift && ["Enter", " "].includes(event.key)) {
        event.preventDefault();
        file.click();
      }
      return;
    }
    const n = event.shiftKey ? 75 : 10;
    const delta = { ArrowLeft: [-n, 0], ArrowRight: [n, 0], ArrowUp: [0, -n], ArrowDown: [0, n] }[
      event.key
    ];
    if (delta) place(view.x + delta[0], view.y + delta[1], view.w, view.h);
    else if (["+", "="].includes(event.key)) zoomBy(1.15);
    else if (event.key === "-") zoomBy(1 / 1.15);
    else return;
    event.preventDefault();
  };

  function point(event) {
    const rect = surface.getBoundingClientRect();
    return {
      x: ((event.clientX - rect.left) * width) / rect.width,
      y: ((event.clientY - rect.top) * height) / rect.height,
    };
  }
  surface.addEventListener(
    "wheel",
    (event) => {
      if (!photo || event.ctrlKey || !event.deltaY) return;
      event.preventDefault();
      const at = point(event);
      move(at, at, event.deltaY < 0 ? 1.08 : 1 / 1.08);
    },
    { passive: false },
  );

  const pointers = new Map();
  let tap;
  surface.onclick = () => {
    if (gift && !photo) file.click();
  };
  function gesture() {
    const [a, b] = pointers.values();
    if (!b) return { ...a, span: 1 };
    return {
      x: (a.x + b.x) / 2,
      y: (a.y + b.y) / 2,
      span: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
    };
  }
  surface.onpointerdown = (event) => {
    if (event.button !== 0 || pointers.size === 2 || (gift && !photo)) return;
    surface.setPointerCapture(event.pointerId);
    pointers.set(event.pointerId, point(event));
    tap = pointers.size === 1 ? event : null;
  };
  surface.onpointermove = (event) => {
    if (!pointers.has(event.pointerId)) return;
    if (tap && Math.hypot(tap.clientX - event.clientX, tap.clientY - event.clientY) < 4) return;
    tap = null;
    const prev = gesture();
    pointers.set(event.pointerId, point(event));
    const now = gesture();
    if (photo) move(prev, now, now.span / prev.span);
    else if (!gift) {
      const value = 100 * (1 - now.x / width);
      showTime(Math.abs(value - 50) < 4 ? 50 : value);
    }
  };
  surface.onpointerup = (event) => {
    if (!pointers.delete(event.pointerId) || !tap) return;
    const at = point(event);
    tap = null;
    if (photo) meet(at);
    else showTime(time.valueAsNumber !== 50 ? 50 : at.x < width / 2 ? 0 : 100);
  };
  surface.onlostpointercapture = (event) => {
    pointers.delete(event.pointerId);
  };

  // A filename or a browser-supplied MIME type alone can be misleading. Decode
  // raster formats only, directly from a Blob, never as a document or a URL.
  async function readPhoto(input) {
    const bytes = new Uint8Array(await input.slice(0, 12).arrayBuffer());
    const signature = String.fromCharCode(...bytes);
    const type = signature.startsWith("\xff\xd8\xff")
      ? "image/jpeg"
      : signature.startsWith("\x89PNG\r\n\x1a\n")
        ? "image/png"
        : signature.startsWith("RIFF") && signature.endsWith("WEBP")
          ? "image/webp"
          : null;
    if (!type) throw new Error();
    return createImageBitmap(input.slice(0, input.size, type));
  }
  async function load(input) {
    if (!input) return;
    const id = ++loadNumber;
    clearMessage();
    get("invite").disabled = get("keep").disabled = true;
    status.textContent = "Opening your photo…";
    try {
      const bitmap = await readPhoto(input);
      if (id !== loadNumber) {
        bitmap.close();
        return;
      }
      pointers.clear();
      photo?.close();
      photo = bitmap;
      reset();
      stage();
      surface.focus({ preventScroll: true });
    } catch {
      if (id !== loadNumber) return;
      clearMessage();
      error.textContent = "This photo couldn’t open. Try a JPEG, PNG or WebP.";
    } finally {
      if (id === loadNumber) get("invite").disabled = get("keep").disabled = false;
    }
  }
  get("choose").onclick = get("replace").onclick = () => file.click();
  file.onchange = () => {
    const input = file.files[0];
    file.value = "";
    void load(input);
  };
  get("remove").onclick = () => {
    loadNumber++;
    pointers.clear();
    photo.close();
    photo = null;
    ink.clearRect(0, 0, width, height);
    caption.value = "";
    clearMessage();
    stage();
    get("choose").focus();
  };
  document.ondragover = (event) => {
    event.preventDefault();
    if (event.dataTransfer.types.includes("Files")) main.classList.add("over");
  };
  document.ondragleave = (event) => {
    if (!event.relatedTarget) main.classList.remove("over");
  };
  document.ondrop = (event) => {
    event.preventDefault();
    main.classList.remove("over");
    const files = event.dataTransfer.files;
    if (files.length === 1) void load(files[0]);
    else error.textContent = "Drop one JPEG, PNG or WebP file here.";
  };

  function download(blob, name) {
    const link = document.createElement("a");
    const url = URL.createObjectURL(blob);
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    link.href = url;
    link.download = name;
    link.click();
  }
  get("invite").onclick = () => {
    clearMessage();
    try {
      const image = crop.toDataURL();
      if (!image.startsWith("data:image/png;base64,")) throw new Error();
      const html = envelope(template, program, policy, {
        side,
        image,
        caption: caption.value,
      });
      download(new Blob([html], { type: "text/html;charset=utf-8" }), "Meet me halfway.html");
      status.textContent =
        "Send the HTML file to a friend. They can open it in a browser, even offline.";
      clink();
    } catch {
      error.textContent = "Couldn’t make the invitation. Try a smaller photo.";
    }
  };
  get("keep").onclick = async () => {
    clearMessage();
    const id = loadNumber;
    get("keep").disabled = true;
    status.textContent = "Preparing the PNG…";
    try {
      const blob = await new Promise((resolve) => card.toBlob(resolve));
      if (id !== loadNumber) return;
      if (!blob) throw new Error();
      download(blob, "Halfway.png");
      status.textContent = gift
        ? "Send the PNG back or print it at 10 × 8 inches."
        : "The PNG is yours to keep. Send the HTML invitation so a friend can join in.";
      clink();
    } catch {
      clearMessage();
      error.textContent = "Couldn’t make the PNG. Try a smaller photo.";
    } finally {
      if (id === loadNumber) get("keep").disabled = false;
    }
  };
}
