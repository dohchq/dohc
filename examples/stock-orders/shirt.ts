export function shirt() {
  const picture = document.createElement("span");
  picture.className = "shirt";
  picture.setAttribute("aria-hidden", "true");
  picture.innerHTML = `<svg viewBox="0 0 48 44" fill="none" shape-rendering="crispEdges">
    <path fill="#2a1c13" opacity=".13" d="M13 35h22v2H13zM10 37h28v2H10zM14 39h20v1H14z"/>
    <path fill="currentColor" d="M17 5h4v2h6V5h4v2h4v2h3v3h3v3h2v3h-2v2h-3v2h-3v-2h-2v17H15V20h-2v2h-3v-2H7v-2H5v-3h2v-3h3V9h3V7h4z"/>
    <path fill="#231e30" opacity=".28" d="M19 5h2v2h6V5h2v4h-2v2h-6V9h-2zM15 20h2v15h-2zM31 18h2v17h-2zM15 35h18v2H15zM9 17h2v2h2v2h-3v-2H9zM35 19h2v-2h2v2h-2v2h-2z"/>
    <path fill="#fff" opacity=".35" d="M13 7h4v2h-4zM10 9h3v2h-3zM7 12h3v2H7zM17 12h1v14h-1zM29 9h3v2h-3z"/>
    <path fill="#faedc4" d="M19 15h10v9H19z"/>
    <path fill="#ef7957" d="M25 16h3v3h-3z"/>
    <path fill="#326a6b" d="M19 21h2v-2h2v-2h1v2h1v2h2v-1h2v4H19z"/>
    <path fill="#193b46" d="M19 22h4v1h3v-1h3v2H19z"/>
  </svg>`;
  return picture;
}
