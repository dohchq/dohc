import { useId } from "react";

function Ferry() {
  return (
    <>
      <rect width="240" height="360" fill="#203e68" />
      <path fill="#426684" d="M0 164Q116 136 240 154V232H0Z" />
      <circle cx="166" cy="167" r="35" fill="#ffe5ab" />
      <path
        fill="#142f4b"
        d="M0 151l18 1 22 14 15 1 16 16 18 3 22 18 27 6H0zm240 25-27 12-7 9-23 6-13 7h70z"
      />
      {Array.from({ length: 24 }, (_, i) => (
        <rect
          key={i}
          x={(i * 23) % 83}
          y={174 + ((i * 11) % 17) + ((i * 23) % 83) / 6}
          width="3"
          height="2"
          fill="#ffce87"
        />
      ))}
      <path fill="#132b46" d="M0 209H240V360H0Z" />
      {Array.from({ length: 70 }, (_, i) => (
        <path
          key={i}
          d={`M${(i * 47) % 240} ${210 + ((i * 17) % 106)}h${(i % 27) + 5}`}
          stroke="#638899"
          strokeWidth={(i % 3) + 0.5}
        />
      ))}
      {Array.from({ length: 26 }, (_, i) => (
        <path
          key={i}
          d={`M${140 + ((i * 37) % 34)} ${210 + i * 3.7}h${(i % 21) + 7}`}
          stroke="#f9d698"
          strokeWidth="2"
        />
      ))}
      <path d="M0 262L127 245L0 233Z" fill="#c89262" />
      <path d="M0 278L127 250v-5L0 262Z M84 250h5v74h-5zm32-3h5v50h-5z" fill="#101d2b" />
      <path d="M88 244l2-29h7l-1 29zm9 0 1-29h4l2 29z" fill="#0c192a" />
      <path d="M84 196q7-16 17-4l8 31-36 4z" fill="#f35d35" />
      <circle cx="95" cy="182" r="8" fill="#121c2c" />
      <path fill="#f7ae66" d="M99 184l-11 4c-14-2-19-12-34-3 18-3 23 12 47 3z" />
    </>
  );
}

function Peel() {
  return (
    <>
      <rect width="240" height="360" fill="#f4a13a" />
      <path d="M-14 360Q173 311 185 77" stroke="#4b351f" strokeWidth="5" fill="none" />
      <path
        d="M183 130Q137 87 68 132Q144 177 183 130M158 211Q211 147 252 144Q241 235 158 211"
        fill="#26493a"
      />
      {[
        [-10, 192, 66],
        [82, 240, 79],
        [211, 286, 70],
      ].map(([x, y, r], i) => (
        <g key={i} transform={`translate(${x} ${y}) scale(${r / 70})`}>
          <circle r="70" fill="#da4022" />
          <circle r="62" fill="#ffe3a4" />
          {Array.from({ length: 10 }, (_, j) => (
            <path
              key={j}
              transform={`rotate(${36 * j})`}
              d="M2 -6L3 -56Q20 -58 31 -47L6 -5Z"
              fill={j % 3 === 0 ? "#fc7c28" : "#ed5325"}
            />
          ))}
        </g>
      ))}
    </>
  );
}

function Ferns() {
  return (
    <>
      <rect width="240" height="360" fill="#163e32" />
      {[
        [4, 344, -14, 1.2],
        [76, 354, 18, 1.3],
        [151, 381, 41, 1],
        [248, 295, -29, 1],
        [2, 222, 19, 0.7],
      ].map(([x, y, angle, s], i) => (
        <g
          key={i}
          transform={`translate(${x} ${y}) rotate(${angle}) scale(${s})`}
          fill={["#719452", "#aec176", "#457955", "#86a967", "#648a45"][i]}
        >
          <path d="M-2 0Q-3 -85 15 -196Q1 -82 2 0Z" />
          {Array.from({ length: 15 }, (_, j) => (
            <path
              key={j}
              transform={`translate(${(j * j) / 15} ${-14 - j * 12}) scale(${1 - (j * j) / 232})`}
              d="M0 0Q-28 -4 -44 -39Q-12 -29 0 0Q20 -32 49 -34Q26 -2 0 0Z"
            />
          ))}
        </g>
      ))}
    </>
  );
}

function Corners() {
  return (
    <>
      <rect width="240" height="360" fill="#f5b3b5" />
      {Array.from({ length: 10 }, (_, i) => (
        <path
          key={i}
          d={`M-2 ${123 + i * 11}H60Q${165 - i * 11} ${123 + i * 11} ${165 - i * 11} 229V365M242 ${321 - i * 11}H217Q${114 + i * 11} ${321 - i * 11} ${114 + i * 11} 215V108`}
          fill="none"
          stroke="#343685"
          strokeWidth="6"
        />
      ))}
    </>
  );
}

function Leaving() {
  return (
    <>
      <rect width="240" height="360" fill="#e8e1c8" />
      <circle cx="166" cy="154" r="65" fill="#cb4128" />
      {[
        [27, 163, 1.35, -12],
        [112, 192, 0.92, 12],
        [9, 254, 1, -18],
        [98, 255, 0.7, 6],
        [162, 231, 0.54, 4],
      ].map(([x, y, s, a], i) => (
        <path
          key={i}
          transform={`translate(${x} ${y}) rotate(${a}) scale(${s})`}
          fill="#212b2b"
          d="M-15 -40Q32 -28 44 -5Q66 -27 102 -19Q74 -15 62 1L77 5L47 8L16 26L29 9L11 12L36 1Q28 -21 -15 -40"
        />
      ))}
    </>
  );
}

const jackets = {
  "01": { Art: Peel, ink: "#45210f", italic: true, sans: false },
  "02": { Art: Ferns, ink: "#fbebbb", italic: false, sans: false },
  "03": { Art: Ferry, ink: "#fff1c4", italic: false, sans: false },
  "04": { Art: Corners, ink: "#282569", italic: false, sans: true },
  "05": { Art: Leaving, ink: "#282623", italic: true, sans: false },
};

export function Cover({ id, title, author }: { id: string; title: string; author: string | null }) {
  const texture = useId();
  const { Art, ink, italic, sans } = jackets[id as keyof typeof jackets] ?? jackets["05"];
  const split = title.lastIndexOf(" ");
  const lines = split > 0 ? [title.slice(0, split), title.slice(split + 1)] : [title];
  return (
    <svg viewBox="0 0 240 360" aria-hidden="true" focusable="false">
      <Art />
      <g
        fill={ink}
        textAnchor="middle"
        fontFamily={sans ? "Arial, sans-serif" : "Georgia, serif"}
        fontStyle={italic ? "italic" : "normal"}
        fontWeight={sans ? "900" : "normal"}
      >
        {lines.map((line, i) => (
          <text
            key={i}
            x="122"
            y={lines.length === 1 ? 75 : 54 + i * 44}
            fontSize={Math.min(50, 370 / line.length)}
            letterSpacing="-1"
          >
            {line}
          </text>
        ))}
      </g>
      {author && (
        <g>
          <rect
            x="0"
            y="310"
            width="240"
            height="50"
            fill={
              id === "02" ? "#163e32" : id === "04" ? "#f5b3b5" : id === "01" ? "#f4a13a" : "none"
            }
          />
          <text
            x="122"
            y="341"
            fill={ink}
            textAnchor="middle"
            fontSize={Math.min(15, 210 / author.length)}
            fontFamily="Arial, sans-serif"
            fontWeight="bold"
            letterSpacing=".16em"
          >
            {author.toUpperCase()}
          </text>
        </g>
      )}
      <filter id={texture}>
        <feTurbulence type="fractalNoise" baseFrequency=".61" numOctaves="3" stitchTiles="stitch" />
      </filter>
      <rect
        width="240"
        height="360"
        filter={`url(#${texture})`}
        opacity=".24"
        style={{ mixBlendMode: "soft-light" }}
      />
    </svg>
  );
}
