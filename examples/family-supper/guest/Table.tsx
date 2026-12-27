import "./supper.css";

export function Lemons() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 148 78"
      fill="none"
      stroke="#315936"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M9 58Q49 9 134 33M71 26l12 17M45 32l-7 12" />
      <path
        fill="#467e49"
        d="M54 29Q35 2 9 12Q23 35 54 29ZM76 25Q88 -1 120 7Q107 27 76 25ZM93 26Q119 22 143 53Q110 56 93 26Z"
      />
      <path stroke="#d0de8d" d="m23 17 23 9m40-6 22-10m-3 22 26 15" />
      <g fill="#ffcf38" stroke="#a7611a">
        <path d="M23 65Q17 52 32 43Q47 34 58 44L63 44Q66 48 62 51Q58 72 31 70Q21 77 23 65Z" />
        <path d="M65 33Q74 28 90 35Q105 40 104 57Q111 65 100 65Q88 73 70 60Q59 52 61 40Q54 31 65 33Z" />
      </g>
      <path stroke="#fff7bd" strokeWidth="5" d="M31 55Q37 46 47 46M70 40Q81 36 90 44" />
      <path stroke="#c2801d" d="m49 59 1 -1m-5 5 1 -1m7-1 1-1m21-7 1 1m5 3 1 1m-1-7 1 1" />
    </svg>
  );
}

const places = [
  [154, 80],
  [300, 80],
  [446, 80],
  [531, 180],
  [446, 280],
  [300, 280],
  [154, 280],
  [69, 180],
];

function Cloth() {
  return (
    <svg
      className="cloth"
      aria-hidden="true"
      viewBox="0 0 600 360"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <defs>
        <pattern id="check" width="32" height="32" patternUnits="userSpaceOnUse">
          <path fill="#fff2db" d="M0 0h32v32H0z" />
          <g fill="#ed5441" opacity=".42">
            <path d="M0 0h16v32H0z" />
          </g>
          <path fill="#ea4b35" opacity=".43" d="M0 0h32v16H0z" />
          <path stroke="#fff6e5" opacity=".56" d="M3 0v32M0 3h32M14 0v32M0 14h32" />
        </pattern>
        <g id="setting" fill="none" stroke="#5d4636" strokeWidth="3">
          <path d="M-64 -33v21q5 10 10 0v-21m-5 0v64" />
          <path fill="#fffaf1" d="M58 30v-62q-9 8 -7 27l7 5" />
        </g>
        <g id="basil" stroke="#245637" strokeWidth="2" fill="#528a4e">
          <path d="M0 0Q-27 9 -29 -15Q-4 -22 0 0Q-11 -24 12 -28Q23 -9 0 0Z" />
          <path d="M-20 -10L0 0L9 -20" fill="none" />
        </g>
        <g id="glass">
          <circle r="17" fill="#fff9e4" stroke="#9d6152" strokeWidth="2" />
          <circle r="13" fill="#aa3448" />
          <path d="M-9 2q-1 -8 7 -11" fill="none" stroke="#ffdecb" strokeWidth="3" />
        </g>
      </defs>
      <rect x="4" y="7" width="592" height="352" rx="166" fill="#d49a68" />
      <rect
        x="4"
        y="2"
        width="592"
        height="350"
        rx="164"
        fill="url(#check)"
        stroke="#bd5336"
        strokeWidth="3"
      />
      <rect
        x="14"
        y="12"
        width="572"
        height="330"
        rx="154"
        fill="none"
        stroke="#fff8dc"
        strokeWidth="3"
        strokeDasharray="7 6"
      />
      {places.map(([x, y], i) => (
        <use
          key={i}
          href="#setting"
          transform={`translate(${x} ${y}) rotate(${[180, 180, 180, -90, 0, 0, 0, 90][i]})`}
        />
      ))}
      <use href="#glass" x="216" y="136" />
      <use href="#glass" x="382" y="222" />
      <g stroke="#9e551e" strokeWidth="3" transform="translate(185 188) rotate(-28)">
        <rect x="-42" y="-20" width="84" height="46" rx="23" fill="#d48237" />
        <rect x="-42" y="-24" width="84" height="44" rx="22" fill="#f5b956" />
        <path d="M-26 -11l8 16m8-20L0 4m6 -19 9 17m6-16 7 14" stroke="#fff4bc" strokeWidth="6" />
      </g>
      <g transform="translate(300 180)">
        <circle r="48" cy="4" fill="#b96e4c" />
        <circle r="48" fill="#fff9df" stroke="#254f83" strokeWidth="3" />
        <circle r="42" stroke="#447aac" strokeDasharray="3 6" strokeWidth="4" fill="none" />
        <circle r="35" fill="#efaa32" />
        <g stroke="#ffe790" fill="none" strokeWidth="4">
          {[0, 60, 120, 180, 240, 300].map((angle) => (
            <path
              key={angle}
              transform={`rotate(${angle})`}
              d="M-25 -10C-22 -40 28 -23 13 -2S-16 14 2 -8S28 -6 27 11"
            />
          ))}
        </g>
        <g fill="#e4502b">
          <circle cx="-18" cy="-8" r="7" />
          <circle cx="18" cy="13" r="6" />
          <circle cx="-9" cy="20" r="6" />
        </g>
        <use href="#basil" transform="translate(7 1) scale(.66)" />
      </g>
      <g transform="translate(420 176) rotate(18)">
        <ellipse rx="48" ry="32" fill="#fdf7d6" stroke="#32629a" strokeWidth="3" />
        <use href="#basil" transform="translate(12 -4) rotate(55)" />
        <circle cx="16" cy="6" r="16" fill="#f6c731" stroke="#b47319" strokeWidth="2" />
        <use href="#basil" transform="translate(-14 2) rotate(-72)" />
        <circle cx="-12" cy="-4" r="16" fill="#ffdd42" stroke="#b47319" strokeWidth="2" />
        <path d="M-22 -4q1 -7 8 -9M12 0l5-2" stroke="#fff8cb" strokeWidth="4" />
      </g>
    </svg>
  );
}

export function Table({
  open,
  selected,
  choose,
  names,
}: {
  open: number[];
  selected?: number;
  choose?: (seat: number) => void;
  names?: Map<number, string | null>;
}) {
  return (
    <div className="table" role="group" aria-label="Seats, clockwise from the top left">
      <Cloth />
      {places.map(([x, y], i) => {
        const seat = i + 1;
        const taken = !open.includes(seat);
        const name = names?.get(seat);
        const label = name || (taken ? "Taken" : "Open");
        return (
          <button
            type="button"
            key={seat}
            className={taken ? "plate taken" : "plate"}
            style={{ left: x / 6 + "%", top: y / 3.6 + "%" }}
            aria-pressed={selected === seat}
            aria-label={`Seat ${seat}, ${label}`}
            title={`Seat ${seat}, ${label}`}
            disabled={!choose || (!names && taken)}
            onClick={() => choose?.(seat)}
          >
            {name ? <span>{name}</span> : taken ? "✓" : seat}
          </button>
        );
      })}
    </div>
  );
}
