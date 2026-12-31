// A small real folder for the picker and the native folder-drop trial.
const stops = [
  {
    name: "Beach",
    time: "07:00",
    note: "Look for tiny tracks across the sand before the tide comes in.",
    colors: ["#ffbd83", "#fff2c4", "#277678"],
    shape: "M0 234 Q92 192 194 234 T384 234 V368 H0Z",
  },
  {
    name: "Jetty",
    time: "09:30",
    note: "Ask the ferry crew where to tie up. Leave space for the mail boat.",
    colors: ["#a6dce6", "#fff6d7", "#174160"],
    shape:
      "M0 252 H384 V368 H0Z M0 204 H260 V218 H0Z M72 218 H88 V252 H72Z M230 218 H246 V252 H230Z",
  },
  {
    name: "Market",
    time: "12:15",
    note: "Collect the picnic boxes at the striped awning. Check how many are vegetarian.",
    colors: ["#f7cc5d", "#fff7d5", "#ad382e"],
    shape: "M0 230 L64 160 L128 230 L192 160 L256 230 L320 160 L384 230 V368 H0Z",
  },
];

export const fileSetTrip = stops.flatMap(({ name, time, note, colors, shape }, i) => [
  { path: "Notes/" + name + ".md", contents: `# ${name}\n\n**${time}** · Saturday\n\n${note}\n` },
  {
    path: "Posters/" + name + ".svg",
    contents: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 384 368" width="384" height="368">
  <rect width="384" height="368" fill="${colors[0]}"/>
  <circle cx="${100 + i * 90}" cy="${174 - i * 34}" r="62" fill="${colors[1]}"/>
  <path fill="${colors[2]}" d="${shape}"/>
  <text x="24" y="330" fill="${colors[1]}" font-family="sans-serif" font-weight="700" font-size="52">${name}</text>
</svg>`,
  },
  {
    path: "Counts/" + name + ".csv",
    contents: `Booking,People,Vegetarian\nFamilies,${i + 8},3\nGuides,2,1\n`,
  },
]);
