// A cut-paper stage. Only the playhead moves the scenery, including on rewind.
function row(count, draw) {
  return Array.from({ length: count }, (_, i) => draw(i)).join("");
}

function festoon(x1, y1, x2, y2, drop, n) {
  const cord = `M${x1} ${y1}q${(x2 - x1) / 2} ${(y2 - y1) / 2 + drop} ${x2 - x1} ${y2 - y1}`;
  return (
    `<path d="${cord}" fill="none" stroke="#19162e" stroke-width="2"/>` +
    row(n - 1, (i) => {
      const t = (i + 1) / n;
      return `<g transform="translate(${x1 + (x2 - x1) * t},${y1 + (y2 - y1) * t + 2 * t * (1 - t) * drop})">
        <circle r="13" cy="6" fill="url(#glow)"/><path d="M0 0v4" stroke="#19162e"/>
        <rect x="-2.4" y="3" rx="2" width="4.8" height="7" fill="#fff4be"/></g>`;
    })
  );
}

export function pierScene() {
  const scene = document.createElement("div");
  scene.className = "scene";
  scene.setAttribute("aria-hidden", "true");
  scene.innerHTML = `<svg viewBox="0 0 800 240" xmlns="http://www.w3.org/2000/svg">
    <defs>
      <linearGradient id="dusk" x2="0" y2="1">
        <stop stop-color="#453381"/><stop offset=".32" stop-color="#b5538b"/>
        <stop offset=".55" stop-color="#ff916f"/><stop offset=".63" stop-color="#ffd893"/>
        <stop offset=".64" stop-color="#e46b76"/><stop offset="1" stop-color="#553872"/>
      </linearGradient>
      <linearGradient id="sunset">
        <stop offset=".07" stop-color="#191a39"/><stop offset=".62" stop-color="#191a39" stop-opacity="0"/>
      </linearGradient>
      <radialGradient id="glow">
        <stop stop-color="#ffe2a1" stop-opacity=".94"/><stop offset="1" stop-color="#f2927d" stop-opacity="0"/>
      </radialGradient>
      <clipPath id="horizon"><rect width="800" height="156"/></clipPath>
      <path id="person" d="M-4 0l1-18q-3-8 3-8t3 8L4 0Z"/>
      <path id="star" d="M0-4Q0 0 3 0Q0 0 0 4Q0 0-3 0Q0 0 0-4"/>
    </defs>
    <path fill="url(#dusk)" d="M0 0h800v240H0z"/>
    <path id="night" fill="#151545" d="M0 0h800v240H0z"/>
    <g fill="#ffdda6">${row(55, (i) => `<use href="#star" transform="translate(${241 + ((i * 37) % 560)} ${5 + ((i * 53) % 99)}) scale(${0.25 + (i % 5) * 0.2})"/>`)}</g>
    <g clip-path="url(#horizon)"><g id="sun"><circle cx="540" cy="124" r="88" fill="url(#glow)"/><circle cx="540" cy="124" r="36" fill="#ffde94"/></g></g>
    <g fill="#ffd4af" opacity=".57"><path d="M364 94h142l-82 4zM616 103h-80l44-4zM456 117h69l-110 5zM682 86h94l-137 5z"/></g>
    <path fill="#72416b" d="M250 157v-38l75-22 32 17 24-6 76 27 22-1 42 18 71-7 49-25 29 5 61-11 70-33v76z"/>
    <path fill="#42305e" d="M301 158v-29h61v-8l48 4 36 22 80 9 80-6 37-12 61-2 96-34v56z"/>
    <path fill="#2a2856" d="M410 154l3-32h8l2 32zm1-34 6-7 6 7zm-20 34v-13l9-6 8 6v13z"/>
    <path d="M414 124h6v4h-6z" fill="#ffdd9e"/>
    ${row(55, (i) => `<path d="M${340 + ((i * 97) % 470)} ${158 + ((i * 19) % 82)}h${(i % 8) * 5 + 2}" stroke="#f9a982" stroke-opacity=".42" stroke-width="1.5"/>`)}
    <g id="ferry">
      <path d="M0 0h99l-12 11H12zM16 0v-16h58v4h9V0zM27-16v-10h11v10zM55-16v-7h12v7z" fill="#262144"/>
      <path d="M21-9h57" stroke="#ffdf9a" stroke-width="5" stroke-dasharray="5 3"/>
      <path d="M-18 12h121" stroke="#ffd397" stroke-width="2"/>
    </g>
    <path fill="#191936" d="M365 195H800v17H365zM588 65h5v175h-5zm178-31h6v206h-6zM389 211h12v29h-12zm115 0h12v29h-12z"/>
    <path stroke="#f69372" stroke-width="3" d="M368 195h432"/>
    <path fill="#ffd296" fill-opacity=".22" d="M597 95l29 99h77zm147-13-97 112h68z"/>
    <g fill="#1d193c">
      <use href="#person" transform="translate(673 194) scale(1.95)"/>
      <path d="M671 167l-22-12 1-4 23 9 20-17 3 3-19 24z"/>
      <path d="M681 167h14l-5 4h-9zM685 171h2v23h-2z"/>
      <use href="#person" transform="translate(627 194) scale(1.48)"/>
      <use href="#person" transform="translate(721 194) scale(1.52)"/>
      <path d="M610 193l8-25 15-1 12 26zm96 0 7-27h15l12 27z"/>
      <path d="M392 197V54h4v143zm0-142 36 8-36 8z"/>
    </g>
    <g fill="#17152f">${row(40, (i) => `<use href="#person" transform="translate(${333 + i * 12} ${236 + ((i * 5) % 14)}) scale(${1.1 + (i % 3) * 0.28})"/>`)}</g>
    ${festoon(90, -64, 394, 65, 68, 15)}
    ${festoon(394, 65, 590, 70, 41, 12)}
    ${festoon(590, 70, 769, 42, 50, 10)}
    ${festoon(420, -58, 769, 42, 81, 12)}
    ${festoon(769, 42, 915, 53, 97, 8)}
    <g id="lights">${row(
      12,
      (i) => `<g transform="translate(${436 + i * 29} ${203 + ((i * 13) % 28)})">
      <circle r="26" fill="url(#glow)"/><rect rx="4" x="-5" y="-7" width="10" height="14" fill="#ffc666"/>
      <path d="M-4-7h8M-4 7h8" stroke="#f96b53" stroke-width="2"/></g>`,
    )}</g>
    <path fill="url(#sunset)" d="M0 0h800v240H0z"/>
  </svg>`;
  return scene;
}

export function light(scene, score, now) {
  const { plan, finish } = score;
  const phase = (now - plan.start) / Math.max(1, finish - plan.start);
  const crossing = (now - plan.at) / Math.max(1, plan.minutes);
  const place = (selector, x, y) =>
    scene.querySelector(selector).setAttribute("transform", `translate(${x} ${y})`);
  scene.querySelector("#night").setAttribute("opacity", phase * 0.87);
  scene.querySelector("#ferry").setAttribute("opacity", plan.minutes ? "1" : "0");
  place("#sun", 0, 64 * phase);
  place("#ferry", Math.min(840, Math.max(0, 418 + crossing * 200)), 165);
  place("#lights", 0, -114 * Math.max(0, phase - 0.64));
}
