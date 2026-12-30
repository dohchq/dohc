// Markup the home and Drive pages share. The build puts it where each comment is.

const SYMBOLS = `<symbol id="cloud" viewBox="0 0 96 20"><path fill="var(--cloud-shade)" d="M44 8h9v1H44zM40 9h17v1H40zM38 10h21v1H38zM36 11h25v1H36zM35 12h27v1H35zM34 13h29v1H34zM25 14h39v1H25zM22 15h50v1H22zM19 16h57v1H19zM22 17h30v1H22z"/><path fill="var(--cloud)" d="M44 1h9v1H44zM40 2h17v1H40zM38 3h21v1H38zM36 4h25v1H36zM35 5h27v1H35zM34 6h29v1H34zM25 7h39v1H25zM22 8h22v1H22zM53 8h19v1H53zM19 9h21v1H19zM57 9h19v1H57zM18 10h20v1H18zM59 10h20v1H59zM16 11h20v1H16zM61 11h20v1H61zM16 12h19v1H16zM62 12h24v1H62zM15 13h19v1H15zM63 13h26v1H63zM14 14h11v1H14zM64 14h27v1H64zM14 15h8v1H14zM72 15h20v1H72zM4 16h15v1H4zM76 16h16v1H76zM60 18h24v1H60z"/></symbol>
  <symbol id="wisp" viewBox="0 0 60 12"><path fill="var(--cloud-shade)" d="M30 3h9v1H30zM26 4h17v1H26zM24 5h21v1H24zM15 6h31v1H15zM11 7h36v1H11zM9 8h42v1H9zM10 9h24v1H10z"/><path fill="var(--cloud)" d="M30 0h9v1H30zM26 1h17v1H26zM24 2h21v1H24zM15 3h15v1H15zM39 3h7v1H39zM11 4h15v1H11zM43 4h4v1H43zM9 5h15v1H9zM45 5h6v1H45zM8 6h7v1H8zM46 6h8v1H46zM7 7h4v1H7zM47 7h9v1H47zM2 8h7v1H2zM51 8h5v1H51zM30 10h22v1H30z"/></symbol>
  <symbol id="dohc-mark" viewBox="0 0 96 104"><path d="M48 10C62.5 10 73 19.5 73 33C73 37.9 71.6 41.3 69.5 45Q68.8 46.3 70.1 47C80.1 52.3 86 61.6 86 73C86 88.6 74 99.5 57.5 99.5C46.4 99.5 37.7 95.6 26 87.4L16 80.4Q12.1 77.7 10.9 73.1C8 62.6 8.2 53.2 10.5 44C15.6 23.6 29.6 10 48 10Z" fill="none" stroke="currentColor" stroke-width="9" stroke-linejoin="round"/><circle cx="38" cy="57.5" r="10" fill="currentColor"/></symbol>`;

const SKY = `<div class="sky meets" aria-hidden="true">
      <i class="sky-band"></i><i class="sky-band"></i><i class="sky-band"></i>
      <i class="stars"></i><i class="stars"></i>
      <i class="sky-light"></i><i class="sky-light"></i>
      <svg class="cloud" viewBox="0 0 96 20" shape-rendering="crispEdges"><use href="#cloud"/></svg>
      <svg class="cloud" viewBox="0 0 60 12" shape-rendering="crispEdges"><use href="#wisp"/></svg>
      <i class="sky-ridge"></i><i class="sky-ridge"></i>
    </div>`;

const NOTE = "Doors open at 9\nLast Ferry by the door\nBring price cards";

/** The Print launch canvas on a desktop computer and a laptop. When it's live, the note
    on each can be edited and a change shows up on the other. */
function computers(live: boolean) {
  const lazy = live ? "" : ' loading="lazy"';
  const screen = (where: "laptop" | "desktop") => `<div class="screen">
          <p class="screen-bar"><svg aria-hidden="true"><use href="#dohc-mark"/></svg>Print launch</p>
          <div class="screen-grid">
            <div class="screen-note"><b>Launch notes</b><div>${
              live
                ? `<textarea aria-label="Launch notes on your ${where}" spellcheck="false" autocomplete="off" rows="3">${NOTE}</textarea><p class="screen-caret" aria-hidden="true"></p>`
                : `<p>${NOTE}</p>`
            }</div></div>
            <div class="screen-print"><b>Last Ferry</b><img src="/ferry-print.webp" width="344" height="430" alt="${live && where === "desktop" ? "A white ferry crossing in front of a red sun" : ""}"${lazy}></div>${
              live
                ? ""
                : `
            <div class="screen-print"><b>Lemon Season</b><img src="/lemons-print.webp" width="344" height="430" alt=""${lazy}></div>`
            }
          </div>
        </div>`;
  return `<div class="computers"${
    live
      ? " data-demo"
      : ' role="img" aria-label="The same canvas open on a desktop computer and a laptop"'
  }>
      <div class="desktop">
        <div class="case">${screen("desktop")}</div>
        <i class="foot"></i>
      </div>
      <div class="laptop">
        <div class="case">${screen("laptop")}</div>
        <i class="deck"></i>
      </div>${
        live
          ? `
      <div class="trailer" aria-hidden="true"><i></i><i></i><i></i></div>
      <button class="car" type="button" aria-label="Stop the car" disabled><i></i></button>`
          : ""
      }
    </div>`;
}

/** The form to request a Drive invite. The page has one at each end, so each needs its own id. */
const waitlist = (
  id: string,
) => `<form class="waitlist" data-waitlist method="post" action="https://app.loops.so/api/newsletter-form/cmuegff8m01nl0j182sc6dixh">
        <div class="waitlist-field">
          <label class="visually-hidden" for="${id}">Email address</label>
          <input id="${id}" name="email" type="email" size="12" autocomplete="email" required placeholder="you@example.com" />
          <input type="hidden" name="source" value="Drive waitlist" />
          <button class="btn btn-primary" type="submit">Request an invite</button>
        </div>
        <p class="waitlist-status" data-waitlist-status role="status" tabindex="-1"></p>
      </form>`;

export function fillPartials(html: string): string {
  let forms = 0;
  return html
    .replaceAll("<!-- waitlist -->", () => waitlist(`waitlist-email-${++forms}`))
    .replace("<!-- scenery-symbols -->", SYMBOLS)
    .replaceAll("<!-- sky -->", SKY)
    .replace("<!-- computers -->", () => computers(false))
    .replace("<!-- live-computers -->", () => computers(true));
}
