// The bulbs count jobs that different hands can cover, not votes or names.
export function Evening({ count, lit, on }: { count: number; lit: number; on: boolean }) {
  return (
    <svg viewBox="0 0 480 216" className={"evening" + (on ? " on" : "")} aria-hidden="true">
      <defs>
        <linearGradient id="dusk" x2="0" y2="1">
          <stop stopColor="#473d86" stopOpacity="0" />
          <stop offset=".68" stopColor="#a76395" />
          <stop offset="1" stopColor="#ff9c67" />
        </linearGradient>
        <radialGradient id="light">
          <stop stopColor="#fff1a6" stopOpacity=".86" />
          <stop offset=".4" stopColor="#ffb241" stopOpacity=".42" />
          <stop offset="1" stopColor="#ffad62" stopOpacity="0" />
        </radialGradient>
        <linearGradient id="paper">
          <stop stopColor="#ffa447" />
          <stop offset=".48" stopColor="#fff3b0" />
          <stop offset="1" stopColor="#ff9c4b" />
        </linearGradient>
        <path id="star" d="M0-7Q1-1 5 0Q1 1 0 7Q-1 1-5 0Q-1-1 0-7" fill="#fff5bb" />
      </defs>
      <path fill="url(#dusk)" d="M0 0h480v216H0z" />
      <circle cx="368" cy="42" r="49" fill="#ffc281" opacity=".09" />
      <circle cx="368" cy="42" r="33" fill="#ffe7aa" />
      <path fill="#ffd490" d="M379 13a33 33 0 0 1-32 57q37 7 32-57" />
      <path
        fill="#ffe6ce"
        opacity=".32"
        d="M295 52q5-8 32-5q12-13 29 2q15-2 18 3zM31 88q2-8 22-4q9-12 24-5q14-3 25 9zM410 97q8-9 16-6q18-14 35 1l19 5z"
      />
      {[
        [43, 37],
        [210, 25],
        [300, 68],
        [116, 102],
        [276, 125],
        [437, 29],
        [152, 12],
      ].map(([x, y], i) => (
        <use href="#star" key={i} transform={`translate(${x} ${y}) scale(${i % 2 ? 0.6 : 1})`} />
      ))}
      <g className="wish">
        <path d="M80 23l79-21-72 27z" fill="#fff0bc" opacity=".63" />
        <use href="#star" x="84" y="27" />
      </g>
      <path
        fill="#675080"
        d="M0 130h31v-12h44v28h28v-18h14v-9h15v9h15v32h20v-16h32v14h26v-26h22v-7h21v14h19v8h21v-24h26v18h47v-18h23v-10h14v10h51v17h11v77H0z"
      />
      {Array.from({ length: 15 }, (_, i) => {
        const y = 139 + ((i * 17) % 37);
        return (
          <g key={i} transform={`translate(${i * 34 - 5} ${y})`}>
            <path fill={i % 3 ? "#393561" : "#45406f"} d="M0 0h36v88H0z" />
            <path fill="#29294f" d="M-3 0h41v4H-3z" />
            <path fill={i % 2 ? "#fdb679" : "#9e7caa"} d="M7 9h6v9H7zM19 9h6v9h-6zM7 24h6v9H7z" />
          </g>
        );
      })}
      <g stroke="#1e203f" strokeWidth="3">
        <path d="M49 139V97m-14 10h31m-21 9h16m366 34v-41m-12 8h26M0 185h480m-403 0v31m345-31v31" />
        <path d="M-5 7Q240 118 485 7" strokeWidth="2" fill="none" />
      </g>
      {Array.from({ length: count }, (_, i) => {
        const t = (i + 0.75) / (count + 0.5);
        const y = 7 + 222 * t * (1 - t);
        return (
          <g key={i} transform={`translate(${490 * t - 5} ${y}) scale(${count > 8 ? 0.7 : 1})`}>
            <g className={i < lit ? "bulb lit" : i === lit ? "bulb next" : "bulb"}>
              <path d="M0 0v16" stroke="#1a1c39" strokeWidth="2.5" />
              <circle className="halo" cy="34" r="62" fill="url(#light)" />
              <path fill="#242542" d="M-7 12H7v8H-7zM-6 49H6v5H-6z" />
              <ellipse
                cy="33"
                rx="16"
                ry="17"
                fill={i < lit ? "url(#paper)" : "#4f466d"}
                stroke={i < lit ? "#ffe59a" : "#ba93ac"}
                strokeWidth="1.6"
              />
              <path
                d="M-13 24Q0 26 13 24M-16 33Q0 35 16 33M-13 42Q0 44 13 42M-5 17Q-12 32-5 49M5 17Q12 32 5 49"
                fill="none"
                stroke={i < lit ? "#ce6e36" : "#b398b3"}
                opacity=".62"
              />
              <path fill={i < lit ? "#ffb455" : "#b494af"} d="M-1 54h2l2 11h-6z" />
            </g>
          </g>
        );
      })}
      <g fill="#151931">
        <path d="M0 200h480v16H0zM0 151h20v54H0zM458 143h22v60h-22z" />
        <path d="M335 204q-1-19 9-28l-3-19 9 7q5-2 11 0l8-7-3 18q-1 4-6 6 10 11 6 23z" />
        <path
          d="M361 200q11-12 19-3t16-2"
          stroke="#151931"
          strokeWidth="5"
          fill="none"
          strokeLinecap="round"
        />
        <path d="M101 178q-2-22-19-20 0 14 19 20m7 0q7-20 18-17-1 11-18 17m-4 3q-11-25 0-34 6 5 0 34M90 178h29l-4 23H94z" />
      </g>
    </svg>
  );
}
