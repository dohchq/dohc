// The first card's two washable underdrawings. Coordinates share the pen's 400 × 300 paper.
export function Miso({ full }: { full: boolean }) {
  const ink = "#402e35";
  const honey = "#ffab52";
  const cream = "#fff2d8";
  const rust = "#d46632";
  return (
    <g stroke={ink} strokeWidth="4.3" strokeLinecap="round" strokeLinejoin="round" fill="none">
      <path
        fill="#f1dfb9"
        stroke="none"
        d="M60 243Q93 228 160 231T331 235Q365 239 368 249Q361 264 252 265Q160 277 78 261Q20 253 60 243"
      />
      <path
        d="M54 250l32 -6m-7 13 34 -8m181 7 45 -11m-31 16 25 -6m-194 16 12 -1"
        stroke="#d5b789"
        strokeWidth="2.6"
      />
      <g className="tail">
        <path
          fill={honey}
          d="M273 191Q329 188 330 153C331 133 312 116 322 103C337 85 362 112 360 151Q358 215 286 225Z"
        />
        <path stroke={rust} strokeWidth="8" d="M337 151q5 -6 16 -3m-22 22q7 -3 17 3m-28 13 8 8" />
        <path
          fill={cream}
          stroke="none"
          d="M328 104q17 -11 26 23l-8 -4 -3 7 -5 -6 -8 4q-9 -17 -2 -24"
        />
      </g>
      <path d="M106 138Q58 173 70 221L325 222Q335 163 292 144" fill={honey} />
      <path d="M77 197l16 -3m-9 -14 9 2m220 12 -12 -4m8 -8 -6 -1" stroke={rust} strokeWidth="7" />
      <g transform={full ? "translate(1 -8) rotate(3 200 115)" : "rotate(-4 200 115)"}>
        <path
          fill={honey}
          d="M101 85Q95 52 105 26Q110 16 132 29L163 50Q199 42 237 51C248 44 277 20 288 25Q297 27 299 52L298 87Q311 104 309 119L315 128L306 130L310 138Q288 174 204 177Q122 178 95 146L84 138L93 135L84 126L92 124Q88 105 101 85Z"
        />
        <path
          fill="#f67869"
          strokeWidth="3.3"
          d="M113 77Q109 54 115 38Q129 42 147 60Q129 62 113 77ZM253 60Q269 46 284 40L285 77Q272 64 253 60Z"
        />
        <path
          stroke="none"
          fill={rust}
          d="M170 51q6 33 14 26l-2 -27m10 -2q3 45 11 36l2 -36m10 1q-1 33 7 26l6 -25M97 106q31 4 28 -4l-23 -9m-7 24q30 -1 23 6l-21 4m205 -24q-32 3 -27 -3l22 -9m7 20q-32 2 -23 8l22 2"
        />
        <path
          d="M113 138q21 -12 32 -10c31 -1 34 -26 52 -25s24 24 61 23q22 1 34 15Q261 177 193 173Q132 172 113 138"
          fill={cream}
          stroke="none"
        />
        <path d="M129 80l15 -4m107 -1 10 3" strokeWidth="3.1" />
        {full ? (
          <>
            <path strokeWidth="6.5" d="M131 110q13 -23 28 -4m77 -2q13 -18 28 4" />
            <path fill="#ef7464" strokeWidth="3.6" d="M183 130Q193 162 207 136L211 127L195 124Z" />
            <path d="M195 130l1 6" strokeWidth="2.4" />
          </>
        ) : (
          [145, 251].map((x) => (
            <g key={x} transform={`translate(${x} 102)`}>
              <ellipse rx="12" ry="14" fill={ink} />
              <circle cx="-4" cy="-6" r="4.5" fill="white" stroke="none" />
              <circle cx="4.5" cy="5" r="2.1" fill="#ffde91" stroke="none" />
            </g>
          ))
        )}
        <path d="M181 126q7 8 16 -5q7 11 17 4" strokeWidth="3.8" fill={cream} />
        <path d="M190 115q6 -2 14 0l-7 6Z" fill={ink} />
        <path stroke="#f07857" strokeWidth="5" d="M131 123l-4 6m13 -5 -4 6m119 -8 4 6m4 -8 4 6" />
        <path
          d="M117 123Q82 113 64 117m52 16 -41 5m45 3 -24 10m184 -31 43 -9m-41 19 49 2m-52 7 31 10"
          strokeWidth="3"
        />
      </g>
      <path
        fill={cream}
        d="M118 217C105 194 85 188 69 202Q48 222 65 233Q73 241 104 236L128 231M284 212Q311 180 329 207C348 232 327 240 295 236L271 230"
      />
      <path d="M78 222q-6 3 -4 13m18 -12 -3 13m231 -16q8 4 5 15m-20 -13q5 3 4 14" strokeWidth="3" />
      <path
        fill="#4d90de"
        d="M102 183C109 210 119 232 139 246L134 256C145 269 249 271 266 253L259 245Q291 223 298 184Z"
      />
      <path d="M146 247Q190 260 247 247M118 204q5 15 14 20" stroke="#215395" strokeWidth="4.8" />
      <path fill="#aadceb" d="M99 184C95 158 299 157 302 183C305 218 93 216 99 184Z" />
      <path
        fill="#2a679e"
        strokeWidth="3.4"
        d="M112 186C126 169 269 166 288 185C275 204 130 205 112 186Z"
      />
      <path d="M147 184q24 -6 77 -4" stroke="#9ad2ed" strokeWidth="3.8" />
      {full && (
        <g strokeWidth="3.2" fill="#b95f32">
          <path d="M115 187Q111 172 136 172Q139 157 155 164Q158 146 177 154Q189 137 203 149Q216 141 225 156Q247 149 251 166Q269 159 271 174Q291 173 285 186Q235 209 115 187Z" />
          <path
            fill="#ec9140"
            d="M144 180q-8 -9 5 -11q14 4 4 13Zm24 -15q5 -11 13 -2q0 11 -11 9Zm23 18q0 -16 13 -11q7 9 -3 14Zm25 -20q10 -7 13 4q-7 11 -14 3Zm24 24q-4 -12 7 -12q11 6 1 13Z"
          />
          <path d="M132 184l1 1m33 -1q6 -6 11 1m19 -26 5 1m22 23 3 -1m38 0 3 2" />
        </g>
      )}
      <path
        fill={cream}
        strokeWidth="3.3"
        d="M177 228Q198 206 215 225L231 216Q226 227 231 236L214 230Q194 246 177 228Z"
      />
      <circle cx="189" cy="226" r="2.6" fill={ink} stroke="none" />
      {full ? (
        <g className="hearts">
          <path fill="#fb5951" d="M54 98C12 80 39 52 54 74C67 44 94 72 54 98Z" />
          <path
            fill="#fb5951"
            strokeWidth="3.2"
            d="M342 68C317 46 337 35 343 51C357 36 372 59 342 68Z"
          />
          <path
            stroke="#e89517"
            d="M39 133v18m-8 -9 16 1m21 -108 4 12m-9 -4 13 -4m296 39 -3 12m-4 -7 12 3"
          />
        </g>
      ) : (
        <g transform="rotate(-13 63 81)">
          <path strokeWidth="7.2" d="M45 71C43 49 78 53 75 71Q74 78 63 81Q56 83 58 92m1 12 0 1" />
          <path stroke="#da7638" d="M30 60l-8 -9m17 -2 -4 -11" />
        </g>
      )}
    </g>
  );
}
