/** What an empty Room shows. */
export const RoomMark = () => (
  <svg className="cv-room-mark" viewBox="0 0 36 28" aria-hidden shapeRendering="crispEdges">
    <path fill="currentColor" d="M3 2h20v2h2v13h-2v2H11v2H9v2H7v2H5v-6H3v-2H1V4h2z" />
    <path fill="var(--cv-card)" d="M6 9h3v3H6zM12 9h3v3h-3zM18 9h3v3h-3z" />
    <path fill="var(--cv-card)" d="M15 13h19v12H15z" />
    <path fill="var(--cv-reply)" d="M19 14h14v2h2v7h-2v1h-1v4h-2v-2h-2v-2h-9v-1h-2v-7h2z" />
  </svg>
);
