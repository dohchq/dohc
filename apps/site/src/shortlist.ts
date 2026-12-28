// A closed sample vote. Shortlist owns the decision. The Kyoto canvas shows
// the same record beside Wayfarer, which keeps its own itinerary.
export function shortlistHtml(): string {
  const option = (name: string, votes: number, meet: string, checked = false) =>
    `<label><input type="radio" name="kyoto-place" value="${name}" data-meet="${meet}"${checked ? " checked" : ""}><span>${name}<small>${votes} loved it</small></span></label>`;
  return `<div class="section-head">
    <h2 id="lists-title">Use the same card<br>on two canvases</h2>
    <p class="section-lede">Your friends have voted in <a href="/examples/shortlist">Shortlist</a>. Confirm where to meet after lunch and the meeting point will appear beside your <a href="/examples/wayfarer">Wayfarer</a> itinerary.</p>
  </div>
  <div class="kyoto-demo">
    <div class="kyoto-canvas" data-paper="Paper">
      <div class="kyoto-vote w-body">
        <div class="kyoto-scene">
          <div><p>Shortlist (4 votes)</p><h3>A rainy day in Kyoto</h3></div>
          <svg viewBox="0 0 110 90" aria-hidden="true">
            <path stroke="#6398bd" stroke-width="2" stroke-linecap="round" d="m18 13-4 9m22-18-4 9M8 47l-4 9m90-42-4 9m14 13-4 9M36 62l-4 9m54-22-4 9m16 4-4 9"/>
            <ellipse cx="58" cy="81" rx="38" ry="4" fill="#a6cfe3"/>
            <g transform="rotate(-13 56 44)" stroke="#173857" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">
              <path d="M56 10v57a8 8 0 0 1-16 0" fill="none" stroke-width="4"/>
              <path d="M12 48Q18 14 56 14T100 48Q88 40 78 48Q67 40 56 48Q45 40 34 48Q23 40 12 48Z" fill="#ff694b"/>
              <path d="M34 48Q35 24 56 14Q77 24 78 48M56 14V48" fill="none"/>
              <path d="M24 34q4-6 11-9" stroke="#ffd7a7"/>
            </g>
          </svg>
        </div>
        <fieldset>
          <legend>Both places work for everyone.</legend>
          ${option("Nishiki Market", 3, "east entrance", true)}
          ${option("Kyoto Railway Museum", 2, "ticket office")}
        </fieldset>
        <button type="button">Confirm choice</button>
      </div>
      <p class="kyoto-tab"><i data-swatch="Paper"></i>Together</p>
    </div>
    <svg class="link-arrow" viewBox="0 0 110 64" aria-hidden="true">
      <path id="kyoto-arrow" d="M5 12C30 46 71 55 105 35m-17-4 17 4-7 15"/>
      <use href="#kyoto-arrow"/>
    </svg>
    <div class="kyoto-canvas" data-paper="Mint">
      <div class="kyoto-day w-body">
        <div class="kyoto-scene">
          <div><p>Saturday, May 15</p><h3>Arashiyama</h3></div>
          <svg viewBox="0 0 170 82" aria-hidden="true">
            <circle cx="104" cy="37" r="28" fill="#ec603e"/>
            <path fill="#ffefce" d="M79 21h44l-9 3H71zm20 13h53l-4 3h-38z"/>
            <path fill="#afc9bd" d="M0 82l55-40 19 13 16-7 18 14 25-20 37 27v13z"/>
            <path fill="#5d907f" d="M0 82l34-19 31 9 23-12 21 8 34-13 27 8v19z"/>
            <path fill="#18374b" d="M0 82q42-22 110-6l60-8v14zM55 4h2v21h-2zM36 29q9 1 20-10 11 11 20 10l-8 4h-4v7h-16v-7h-4zM31 44q11 1 25-11 14 12 25 11l-10 5h-4v7h-22v-7h-4zM25 60q12 1 31-12 19 13 31 12l-12 5h-4v12H41V65h-4z"/>
          </svg>
        </div>
        <ol>
          <li><time>08:40</time>Bamboo Grove</li>
          <li><time>09:20</time>Tenryu-ji</li>
          <li><time>11:30</time>Shigetsu lunch</li>
        </ol>
      </div>
      <div class="kyoto-decision w-body">
        <p>After lunch</p>
        <output aria-live="polite" aria-atomic="true"><strong>Waiting for a choice</strong><span>Meet at 3 pm</span></output>
      </div>
      <p class="kyoto-tab"><i data-swatch="Mint"></i>Kyoto</p>
    </div>
  </div>`;
}

export function startShortlist(root: HTMLElement): void {
  const vote = root.querySelector("fieldset")!;
  const button = root.querySelector("button")!;
  const choice = root.querySelector("output")!;
  const place = choice.querySelector("strong")!;
  const message = choice.querySelector("span")!;
  const initialPlace = place.textContent;
  const initialMessage = message.textContent;

  button.addEventListener("click", () => {
    const selected = vote.querySelector<HTMLInputElement>("input:checked")!;
    const confirmed = !vote.disabled;
    vote.disabled = confirmed;
    button.textContent = confirmed ? "Try again" : "Confirm choice";
    choice.toggleAttribute("data-decided", confirmed);
    place.textContent = confirmed ? selected.value : initialPlace;
    message.textContent = confirmed ? `3 pm at the ${selected.dataset.meet}` : initialMessage;
    if (confirmed) choice.scrollIntoView({ block: "nearest" });
    else selected.focus();
  });
}
