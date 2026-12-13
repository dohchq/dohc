import "./styles.css";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  AppProvider,
  copyText,
  useApp,
  useDatasetQuery,
  type WorkArrival,
  type WorkSummary,
} from "dohc/app";
import worldJson from "./world.json";
import { BridgeCard } from "./Bridge.tsx";
import { FieldGuide, WordSprite } from "./FieldGuide.tsx";
import { Starwake } from "./Starwake.tsx";
import { bakeAhead } from "./game/art.ts";
import {
  createIslandAudio,
  prewarmIslandAudio,
  stepSound,
  voiceOf,
  type IslandAudio,
  type Sfx,
} from "./game/audio.ts";
import {
  MESSAGES,
  SEALED,
  bottles,
  type BottleCall,
  type Bottles,
  type Logged,
} from "./game/bottles.ts";
import { LIST_SENT, anotherLight, lampRecord, welcomeBack } from "./game/bridge.ts";
import {
  AREAS,
  CHAPTER,
  CRATES,
  chapterEnd,
  changesSince,
  crates,
  digest,
  looksForWork,
  workTide,
  type Area,
  type Heard,
  type CrateCall,
  type Crates,
  type Opened,
} from "./game/crates.ts";
import { Game, STEP, type Facing, type GameEvent } from "./game/game.ts";
import { askAgent, openOwnFile, openThings as openTable, teachWordRequest } from "./game/host.ts";
import { AWAY, ON_COMPUTER, TOUCH, phoneWords } from "./game/phone.ts";
import {
  BEATS,
  BOARD,
  BUILD_REQUEST,
  BOTTLES,
  BOTTLES_DONE,
  BOTTLE_STALE,
  BOTTLE_SELF,
  BOTTLE_ARRIVES,
  BOTTLE_WAITING,
  CRATE_FORFEIT,
  CRATE_LAND,
  CRATE_LINES,
  CHAPTER_DONE,
  MORNING_MS,
  WREN_LAST,
  WORK_ELSEWHERE,
  WORK_HANDOVER,
  WORK_READY,
  broughtBy,
  chartRead,
  crateArrives,
  causeOf,
  crateHint,
  cutOff,
  placeName,
  noticeChange,
  reaction,
  doneSteps,
  enqueue,
  nextCaption,
  opensMorning,
  firstLight,
  lightChoices,
  waypoint,
  stepOf,
  stepReaction,
  TOCK_AWAKE,
  TOCK_AWAY,
  TOCK_BUSY,
  TOCK_COPIED,
  TOCK_MEET,
  TOCK_NOT_NOW,
  TOCK_SENT,
  workWaits,
  type Beat,
  type Caption,
  readMs,
  type Shown,
  type Step,
} from "./game/keeper.ts";
import {
  CHART_TILE,
  GATE_TILE,
  SPOT_TILES,
  TILE,
  TOCK_TILE,
  at,
  findPath,
  insideWorkshop,
  platformSpotAt,
  type Tile,
} from "./game/map.ts";
import { Island } from "./game/progress.ts";
import {
  CHART_AT,
  MOORING,
  REPLY_CYCLE,
  WEST_LIGHT,
  chartCell,
  draw,
  effectsFor,
  lightSettling,
  nextLight,
  restLight,
  tileAt,
  worldPoint,
  type Effect,
  type Frame,
  type KeeperView,
} from "./game/render.ts";
import { openingScene } from "./game/opening.ts";
import { Pace } from "./game/pace.ts";
import { walk as walkKeeper, walkerAt, type Motion } from "./game/scene.ts";
import { nextReaction } from "./game/laws.ts";
import { ON_LAND, applyWrite, type Thing, type Write } from "./game/types.ts";
import {
  has,
  isSpot,
  isTaughtWord,
  isWater,
  kindOf,
  parseWorld,
  plainWord,
  type World,
} from "./game/world.ts";

const WORD = "2257a409-09a6-54f4-88a0-74069dae9a13";
const WHERE = "02aada63-86da-54f3-ada1-6934a4b25c2b";
// The Bottles table's line, since and lines fields.
const BOTTLE_LINE = "82a98c6a-f2fc-5be4-9c09-963e5c89f746";
const SINCE = "01e9ac04-bc5e-5b76-9118-b0bd8c9774cd";
const STOOD = "a8f3620e-b8d5-5800-b46f-8de80fac645e";
const LINES_TAKEN = "c495d56a-a573-5333-9f47-95923ab0c268";
// The Crates table's fields.
const CRATE_LINE = "48650626-3699-5f17-9c5a-07e2fc6dfc3a";
const CRATE_SINCE = "1d855f9c-1fe2-5a97-88f7-647ceaf0de0d";
const CRATE_PIECES = "3c86cb45-5fe8-5271-a14c-a25550d287fc";
const CRATE_TOOK = "23272e2e-b031-5eb6-8dc7-1ac88faa2951";
const CRATE_FAIR = "e9471087-12d7-5cca-bfb2-b2056fe804a1";
const CRATE_WORLD = "d5fd2a11-c48b-55c3-bf2c-2c308c223670";
const CRATE_HELPED = "c5a4955e-94c4-5f1c-9b51-afa75abf7b64";

interface Row {
  readonly id: number;
  readonly version: number;
  readonly values: Readonly<Record<string, unknown>>;
}

const KEYS: Readonly<Record<string, Facing>> = {
  ArrowUp: "up",
  ArrowDown: "down",
  ArrowLeft: "left",
  ArrowRight: "right",
  KeyW: "up",
  KeyS: "down",
  KeyA: "left",
  KeyD: "right",
};

// Laws heavy enough to earn a beat of stillness: a nest breaking, a fire taking, the gull's snatch.
const WEIGHTY: ReadonlySet<Motion> = new Set<Motion>(["break", "burn", "carried"]);

// Footsteps by what's underfoot.
const STEP_SOUND: Readonly<Record<string, Sfx>> = {
  ".": "step-sand",
  ",": "step-wet",
  "'": "step-grass",
  ":": "step-grass",
  w: "step-wood",
  G: "step-wood",
};

function thingsOf(rows: readonly Row[] | undefined): Thing[] | null {
  if (!rows) return null;
  return rows.flatMap((row) => {
    const word = row.values[WORD];
    const where = row.values[WHERE];
    return typeof word === "string" && typeof where === "string"
      ? [{ line: row.id, word, where, version: row.version }]
      : [];
  });
}

function logOf(rows: readonly Row[] | undefined): Logged[] | null {
  if (!rows) return null;
  return rows.flatMap((row) => {
    const line = row.values[BOTTLE_LINE];
    const since = row.values[SINCE];
    const stood = row.values[STOOD];
    const lines = row.values[LINES_TAKEN] ?? null;
    return typeof line === "number" &&
      typeof since === "number" &&
      typeof stood === "string" &&
      (lines === null || typeof lines === "number")
      ? [
          {
            bottle: row.id,
            line,
            since,
            stood: stood.split(" ").filter(Boolean).map(Number),
            lines,
          },
        ]
      : [];
  });
}

function cratesOf(rows: readonly Row[] | undefined): Opened[] | null {
  if (!rows) return null;
  return rows.flatMap((row) => {
    const v = row.values;
    const line = v[CRATE_LINE];
    const pieces = v[CRATE_PIECES];
    const world = v[CRATE_WORLD];
    const since = v[CRATE_SINCE] ?? null;
    const lines = v[CRATE_TOOK] ?? null;
    return typeof line === "number" &&
      typeof pieces === "string" &&
      typeof world === "string" &&
      (since === null || typeof since === "number") &&
      (lines === null || typeof lines === "number")
      ? [
          {
            crate: row.id,
            line,
            since,
            pieces: pieces.split(" ").filter(Boolean).map(Number),
            lines,
            fair: v[CRATE_FAIR] !== false,
            helped: v[CRATE_HELPED] === true,
            world,
          },
        ]
      : [];
  });
}

const LAWS_TEXT = JSON.stringify(worldJson);
const LAWS_DIGEST = digest(LAWS_TEXT);
const WORLD: World = parseWorld(LAWS_TEXT);
const MOVED = reaction("moved");

type TockOptions = {
  readonly force?: boolean;
  readonly teach?: string;
  // What the keeper says once the job is in the agent's chat.
  readonly said?: string;
};
// Before Beat 5 the player hasn't approved a change yet, so the keeper says where the approval waits.
const TEACH_SENT =
  "Tock's on it! Once your agent edits world.json, click Source changed · Review above.";

function App() {
  const client = useApp();
  const query = useDatasetQuery<{ rows: Row[] }>("things", { limit: 100 }, { live: true });
  const things = useMemo(() => thingsOf(query.data?.rows), [query.data]);
  const logged = useDatasetQuery<{ rows: Row[] }>("bottles", { limit: 100 }, { live: true });
  const log = useMemo(() => logOf(logged.data?.rows), [logged.data]);
  const opened = useDatasetQuery<{ rows: Row[] }>("crates", { limit: 100 }, { live: true });
  const crateLog = useMemo(() => cratesOf(opened.data?.rows), [opened.data]);
  // A read that never arrived leaves an empty sea, so say so. A live read that later fails keeps its last rows.
  const unread =
    (!query.data && query.error) ||
    (!logged.data && logged.error) ||
    (!opened.data && opened.error) ||
    null;
  const crateOut = crateLog?.find((row) => row.lines === null) ?? null;
  const crateChanges = things ? changesSince(things, crateOut) : 0;
  const canvas = useRef<HTMLCanvasElement>(null);
  const overlayCanvas = useRef<HTMLCanvasElement>(null);
  const game = useRef<Game | null>(null);
  const audio = useRef<IslandAudio | null>(null);
  const hintLater = useRef(() => {});
  // Apps run in an opaque origin with no storage, so everything here is derived from the ledger on each load.
  // A page turn waits for its press before the island exists; a first visit shows the island, with you in the barrel.
  const [pageTurn, setPageTurn] = useState(false);
  const turning = useRef(false);
  const checked = useRef(false);
  const [started, setStarted] = useState(true);
  const [burst, setBurst] = useState(false);
  const [caption, setCaption] = useState<Shown | null>(null);
  // The beat the panel shows and its marked step, once the island has settled.
  const [guide, setGuide] = useState<{
    island: Island;
    beat: number;
    step: number;
    done: number;
  } | null>(null);
  const [book, setBook] = useState(false);
  const [sailing, setSailing] = useState<"ashore" | "at sea" | null>(null);
  const [choice, choose] = useState(LIGHTS[0]);
  const paused = useRef(false);
  const preview = useRef<string | undefined>(LIGHTS[0]);
  useLayoutEffect(() => {
    paused.current = sailing === "at sea";
  }, [sailing]);
  const [requested, setRequested] = useState<number | null>(null);
  const [parcel, setParcel] = useState<{ readonly line: number; readonly word: string } | null>(
    null,
  );
  const [title, setTitle] = useState(false);
  const [ending, setEnding] = useState(false);
  // Bottles wait for the morning card to close, and their last card can be put away.
  const [bottle, setBottle] = useState<Bottles | null>(null);
  const [held, setHeld] = useState(false);
  const [shelved, setShelved] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const [crate, setCrate] = useState<Crates | null>(null);
  // What the work summary last said, and what brought each crate in this session.
  const [heard, setHeard] = useState<Heard>(null);
  const [tags, setTags] = useState<ReadonlyMap<number, WorkArrival>>(new Map());
  // How many crates were kept when a chapter's list was put away.
  const [cratesShelved, setCratesShelved] = useState(0);
  // From the sixth keep until the view has been west and back: the kept card stays, and the list waits.
  const [westAhead, setWestAhead] = useState(false);
  // Wren's chart, read at its board.
  const [chartOpen, setChartOpen] = useState(false);
  // The card's What counts? folds away once you're back on the island, so a narrow pane shows the visitor again.
  const [folds, setFolds] = useState(0);
  const rulesOpen = useRef(false);
  const fold = () => {
    if (!rulesOpen.current) return;
    rulesOpen.current = false;
    setFolds((count) => count + 1);
  };
  const [muted, setMuted] = useState(false);
  const [picking, setPicking] = useState(false);
  const [action, setAction] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [tockCard, setTockCard] = useState<{
    shows: "meet" | "setup";
    ask?: string;
    options?: TockOptions;
  } | null>(null);
  // Your list's card, and whether its button still shines from the first light this visit.
  const [bridge, setBridge] = useState(false);
  const [listJob, setListJob] = useState("");
  const [shine, setShine] = useState(false);
  const [problems] = useState(() => WORLD.problems);
  const [problemsDismissed, setProblemsDismissed] = useState(false);
  // Words Tock passed to the agent this session, so their parcel says so and offers to ask again.
  const [askedWords, setAskedWords] = useState<ReadonlySet<string>>(new Set());

  const ui = useRef({
    beat: 0,
    // The furthest beat reached, and the step the panel marked last (-1 just after a beat changes).
    reached: 0,
    stars: [] as readonly number[],
    step: -1,
    introduced: new Set<number>(),
    hint: 0,
    queue: [] as Caption[],
    showing: null as string | null,
    shownBeat: null as number | null,
    cut: false,
    // Next was pressed for the story line showing.
    next: false,
    release: 0,
    // The last of this beat's steps whose button was pressed, and whether this load followed an approval.
    opened: -1,
    turned: false,
    // H asked again for the line showing: it stays its full time from now.
    renew: false,
    settled: null as Island | null,
    effects: [] as Effect[],
    labels: false,
    // Rewrite on a touch screen: every line shows until a tap picks one.
    picking: false,
    // What a finger's action button does now, as E would.
    action: null as string | null,
    // World pixels the cards cover along a touch screen's top, measured a few times a second.
    inset: 0,
    insetAt: 0,
    barrelBurst: false,
    keeper: {
      x: 0,
      y: 0,
      from: { x: 0, y: 0 },
      path: [] as Tile[],
      next: 0,
      alpha: 1,
      facing: "down" as Facing,
    },
    camera: { x: 0, y: 0 },
    // The camera's lead, the shake left from a heavy moment, and when a weighty law's stillness ends.
    lead: { x: 0, y: 0 },
    trauma: 0,
    stillUntil: 0,
    // Sounds and shakes that wait for the moment something lands.
    later: [] as { at: number; sound: Sfx; pan: number; gain: number; trauma: number }[],
    // Where the view leans for a moment; full looks right at it.
    focus: null as { x: number; y: number; until: number; full?: boolean; said?: boolean } | null,
    // The chart's card while it's up, so the view can show the board beside it.
    chartCard: null as HTMLElement | null,
    scale: 2,
    reducedMotion: false,
    // Where each line was last seen, so a line that comes back from a kept crate washes up like a new one.
    lines: new Map<number, string>(),
    // The scene's things that lines was last read from.
    linesOf: null as readonly Thing[] | null,
    // Where each thing was last drawn, for the sparkle as a kept crate's pieces leave the map.
    drawn: new Map<number, { x: number; y: number }>(),
    // Last frame's map, cleared and refilled as the next one.
    drawnSpare: new Map<number, { x: number; y: number }>(),
    // H pressed while a law chain plays out: it answers once the island settles, from where things end up.
    hintWanted: false,
    // The keeper has said why a thrown light came back.
    toldCurrent: false,
    scene: "",
    bottles: null as Bottles | null,
    bottleKey: "",
    log: null as Logged[] | null,
    crates: null as Crates | null,
    crateKey: "",
    crateLog: null as Opened[] | null,
    blocked: null as string | null,
    // The open crate's wrong move the keeper last named, and every one it has said since the crate opened: each is said
    // once, so an Undo of an Undo that brings an old cause back doesn't say it again.
    wrong: null as string | null,
    causes: new Set<string>(),
    told: new Set<string>(),
    seen: new Map<number, string>(),
    // The last bottle's card is put away; the first crate waits for that.
    shelved: false,
    // How many crates were kept when a chapter's list was put away; the next chapter's first crate waits for that.
    cratesShelved: 0,
    // A kept crate's beat: its piece lands on the chart, and the next crate waits until it's over. These and the turn
    // west run on the island's clock, which stops while the page is hidden, so a reveal never ends unseen.
    tideAfter: 0,
    landing: 0,
    lookWest: 0,
    westFrom: 0,
    listAfter: 0,
    // The gull's line is said once a chain, and the laws that acted on an open crate's pieces, or any draught, since
    // your change.
    gullSaid: false,
    laws: new Set<string>(),
    // The bottle write in flight, and the last one sent, so a frame never sends the same one twice.
    asking: false,
    asked: "",
    // Tock has found an agent to run on, this visit.
    tockAwake: false,
    // When the morning you made began, on the island's clock, until its card is put away.
    endingAt: null as number | null,
    heard: null as Heard,
    // The highest arrival this session marked seen, a look in flight, and the crate the island last looked for.
    acked: 0,
    looking: false,
    lookedFor: 0,
    bringing: false,
    tags: new Map<number, WorkArrival>(),
  });
  ui.current.log = log;
  ui.current.crateLog = crateLog;

  // The keeper's next line, on its tick or straight after Next.
  const stepCaption = useCallback(() => {
    if (paused.current) return;
    const now = performance.now();
    setCaption((current) => {
      const shown = nextCaption(current, ui.current, now);
      ui.current.showing = shown?.text ?? null;
      ui.current.shownBeat = shown?.beat ?? null;
      return shown;
    });
  }, []);

  // Captions: each line stays long enough to read, but the keeper never falls behind the player.
  const say = useCallback(
    (
      text: string | readonly string[] | null,
      urgent = false,
      beat: number | null = null,
      wait = false,
    ) => {
      if (!text) return;
      text = typeof text === "string" ? phoneWords(text) : text.map(phoneWords);
      const state = ui.current;
      // A reaction the keeper is saying right now isn't said twice, when a step and the settled island both see it.
      // Asked for again, it stays up.
      if (text === state.showing && (beat === null || urgent)) {
        if (urgent) state.renew = true;
        return;
      }
      const lines = (typeof text === "string" ? [text] : text).map((line) => ({
        text: line,
        beat,
        wait,
      }));
      state.queue = enqueue(state.queue, lines, state.beat, urgent);
      // An urgent line, like a hint or a reaction, shows on this frame rather than the next tick, unless the island is
      // out of sight, where the keeper waits.
      if (urgent) {
        state.cut = true;
        if (!document.hidden) stepCaption();
      }
    },
    [stepCaption],
  );

  // Each new line the keeper says starts with a soft blip of its voice.
  const captionText = caption?.text;
  useEffect(() => {
    if (captionText !== undefined) audio.current?.sfx("blip");
  }, [captionText]);

  useEffect(() => {
    // Out of sight, as under a phone's Things, the keeper waits, and a line on screen keeps its time.
    let hiddenAt = 0;
    const seen = () => {
      if (document.hidden || paused.current) hiddenAt ||= performance.now();
      else if (hiddenAt) {
        const gap = performance.now() - hiddenAt;
        hiddenAt = 0;
        setCaption(
          (current) =>
            current && { ...current, start: current.start + gap, until: current.until + gap },
        );
      }
    };
    document.addEventListener("visibilitychange", seen);
    const timer = window.setInterval(() => {
      seen();
      if (!document.hidden) stepCaption();
    }, 120);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", seen);
    };
  }, [stepCaption]);

  const openThings = useCallback(
    async (input: { history?: boolean; record?: number }) => {
      ui.current.picking = false;
      setPicking(false);
      const opened = await openTable(client, input);
      if (!opened)
        say(
          input.record !== undefined
            ? `Things couldn't open line ${input.record}. Try again in a few seconds.`
            : !AWAY
              ? "You'll find Things in your sidebar under the island's folder."
              : input.history
                ? ON_COMPUTER.history
                : ON_COMPUTER.things,
          true,
        );
      return opened;
    },
    [client, say],
  );

  // From crate 7, the island looks at the work summary with after 0, which marks nothing seen.
  const hear = useCallback(
    (answer: WorkSummary) => {
      const state = ui.current;
      const was = state.heard;
      state.heard = answer.on
        ? { on: true, arrivals: answer.arrivals.filter((arrival) => arrival.id > state.acked) }
        : { on: false, looks: (was && !was.on ? was.looks : 0) + 1 };
      setHeard(state.heard);
      // Turned on while crate 7 waits: now the keeper can say what brings it.
      const handOver = state.crates?.kept.length === CHAPTER && state.crateLog?.length === CHAPTER;
      if (was && !was.on && answer.on && handOver) say(WORK_HANDOVER[1]!, true);
    },
    [say],
  );
  const look = useCallback(
    (again: boolean) => {
      const state = ui.current;
      const brought = state.crateLog?.length ?? 0;
      if (state.looking || !looksForWork(state.beat, brought)) return;
      state.looking = true;
      void (client.workSummary?.({ after: 0 }) ?? Promise.resolve<WorkSummary>({ on: false }))
        .catch((): WorkSummary => ({ on: false }))
        .then((answer) => {
          state.looking = false;
          hear(answer);
          // The desktop may still be counting the night's work as the island opens: look once more in a moment.
          if (again && !(answer.on && answer.arrivals.length))
            window.setTimeout(() => look(false), LOOK_AGAIN);
        });
    },
    [client, hear],
  );
  const turnOn = useCallback(() => {
    void (client.openAccess?.() ?? Promise.resolve(false)).then((opened) => {
      if (!opened) return say(WORK_ELSEWHERE, true);
      // The switch is in dohc's review card, out of the island's sight: look again while it's turned on.
      for (const ms of LOOK_AFTER_SWITCH) window.setTimeout(() => look(false), ms);
    });
  }, [client, look, say]);

  // The morning card, once dawn has risen or at a press on its line. A morning undone since lets the island go on.
  const endingTimer = useRef(0);
  const reveal = useCallback(() => {
    window.clearTimeout(endingTimer.current);
    endingTimer.current = 0;
    const made = ui.current.beat === 8;
    setEnding(made);
    // The keeper's last lines go on under the card at reading pace, not waiting for Next behind it.
    if (made) ui.current.release = 1;
    else {
      setHeld(false);
      ui.current.endingAt = null;
    }
  }, []);
  useEffect(() => () => window.clearTimeout(endingTimer.current), []);
  const skipToMorning = useCallback(() => {
    const skip = opensMorning(endingTimer.current !== 0, ui.current.shownBeat, ui.current.beat);
    if (skip) reveal();
    return skip;
  }, [reveal]);

  // The island looks on load, when it comes to the front or into view, and every few minutes in view.
  const loaded = crateLog !== null;
  useEffect(() => {
    if (!loaded) return;
    look(true);
    const front = () => !document.hidden && look(true);
    const timer = window.setInterval(() => !document.hidden && look(false), LOOK_EVERY);
    window.addEventListener("focus", front);
    document.addEventListener("visibilitychange", front);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", front);
      document.removeEventListener("visibilitychange", front);
    };
  }, [loaded, look]);

  const copy = useCallback(async (text: string) => {
    try {
      await copyText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
      return true;
    } catch {
      setCopied(false);
      return false;
    }
  }, []);

  // Tock passes a job to the owner's agent. With no job, it wakes when there's an agent to run on. Out of reach of
  // one, a job is copied for the owner to paste instead.
  const askTock = useCallback(
    async (text?: string, options: TockOptions = {}) => {
      const { force, teach, said = TOCK_SENT } = options;
      const answer = await askAgent(client, text, { force });
      const state = ui.current;
      if (answer === "ready" || answer === "sent") {
        setTockCard(null);
        if (!state.tockAwake) {
          state.tockAwake = true;
          audio.current?.sfx("beacon-lit");
          const now = game.current?.now ?? 0;
          const at = { x: TOCK_TILE.x * TILE + 8, y: TOCK_TILE.y * TILE - 2 };
          state.effects.push({ kind: "sparkle", ...at, start: now, end: now + 600 });
          if (answer === "ready") say(TOCK_AWAKE, true);
        }
        if (answer === "sent" && teach) {
          setAskedWords((words) => new Set(words).add(teach));
          setParcel((open) => (open && plainWord(open.word) === teach ? null : open));
          say(state.beat < 5 ? TEACH_SENT : TOCK_SENT, true);
        } else if (answer === "sent") {
          setBridge(false);
          say(said, true);
        }
      } else if (answer === "setup")
        setTockCard(
          text === undefined ? { shows: "setup" } : { shows: "setup", ask: text, options },
        );
      else if (answer === "busy") say(TOCK_BUSY, true);
      else {
        setTockCard(null);
        setBridge(false);
        say(text !== undefined && (await copy(text)) ? TOCK_COPIED : TOCK_AWAY, true);
      }
      return answer;
    },
    [client, copy, say],
  );
  // A press on Tock, or E facing it: asleep, the keeper names it and its card says what waking it does.
  const meetTock = useCallback(() => {
    if (ui.current.tockAwake) return say(TOCK_AWAKE[1]!, true);
    say(TOCK_MEET, true);
    // A phone has no agent to wake: the keeper's line says Tock wakes on the computer.
    if (!AWAY) setTockCard({ shows: "meet" });
  }, [say]);
  // Show the exact request even when Tock is awake.
  const requestTock = (ask: string, options?: TockOptions) => {
    setTockCard({ shows: "meet", ask, options });
  };
  // A file from the island's folder, beside it. Where dohc can't open it, the keeper says where it is.
  const openOwn = (file: string) =>
    openOwnFile(client, file).then(
      (opened) =>
        opened || void say(`You'll find ${file} in Files, inside the island's folder.`, true),
    );

  // Make the game once the ledger has loaded, and feed it every later read.
  useEffect(() => {
    if (!things) return;
    if (game.current) {
      game.current.read(things);
      return;
    }
    // The first read decides whether an approval turned the page: if the laws now have something to do,
    // wait for one press before they move anything.
    if (!checked.current) {
      checked.current = true;
      if (nextReaction(things, WORLD, ON_LAND)) {
        turning.current = true;
        setPageTurn(true);
        setStarted(false);
        return;
      }
    }
    if (!started) return;
    const backend = {
      async send(write: Write) {
        if (write.kind === "move")
          await client.invoke(
            "move",
            { line: write.line, version: write.version, from: write.from, to: write.to },
            `move:${crypto.randomUUID()}`,
          );
        else
          await client.invoke(
            "rewrite",
            {
              id: write.line,
              expectedVersion: write.version,
              values: { [WORD]: write.word },
              law: write.law,
            },
            `rewrite:${crypto.randomUUID()}`,
          );
      },
      async read() {
        const reply = await client.read<{ rows: Row[] }>("things", { limit: 100 });
        return thingsOf(reply.rows) ?? [];
      },
    };
    const made = new Game(things, WORLD, backend);
    game.current = made;
    const state = ui.current;
    state.lines = new Map(things.map((thing) => [thing.line, thing.where]));
    const start = made.visitorPoint(0);
    state.camera = { ...start };
    const beat = BEATS[made.island.current]!;
    state.keeper.x = beat.at.x * TILE + 8;
    state.keeper.y = beat.at.y * TILE + 8;
    made.emit = (event) => onEvent(event);
    // Even a first light still on the beach belongs to a returning player.
    const held = made.island.held;
    const taught = held && isTaughtWord(WORLD, held.word) ? held.word : null;
    if (
      !state.barrelBurst &&
      (turning.current ||
        made.island.region !== "south" ||
        made.island.current > 1 ||
        taught !== null ||
        firstLight(made.island))
    ) {
      state.barrelBurst = true;
      setBurst(true);
    }
    if (turning.current) {
      turning.current = false;
      state.turned = true;
      audio.current?.sfx("page-turn");
      const lines = [
        reaction("page-turn"),
        // Only while the causeway is the point: a later page turn shouldn't remark on old stones.
        made.island.current === 5 && has(kindOf(WORLD, "stone"), "floats")
          ? reaction("stones-float")
          : null,
        taught ? `The island knows "${taught}" now.` : null,
      ].filter((line): line is string => line !== null);
      if (lines.length) say(lines, true);
    } else if (taught) {
      // A word just taught, still in hand: the keeper notices it. Once it's set down, later loads say nothing.
      say(`The island knows "${taught}" now.`, true);
    } else say(welcomeBack(made.island));
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- the game is made once; later reads go through game.read
  }, [things, started]);

  const gullOnce = () => {
    const said = ui.current.gullSaid;
    ui.current.gullSaid = true;
    return said ? null : "gull-took";
  };
  const onEvent = (event: GameEvent) => {
    const g = game.current;
    if (!g) return;
    const state = ui.current;
    switch (event.kind) {
      case "step": {
        const step = event.step;
        const effects = effectsFor(step, g.now);
        state.effects.push(...effects);
        const write = step.write;
        const heavy = has(kindOf(WORLD, step.fromWord), "heavy");
        const pan = Math.max(-1, Math.min(1, (step.to.x - state.camera.x) / 240));
        // A thing thrown, set down or falling sounds where it lands; a heavy one jolts the camera.
        const landing =
          step.motion === "fall" ||
          (step.motion === "hop" && write.kind === "move" && write.from === "pack")
            ? effects.find((effect) => effect.kind === "splash" || effect.kind === "dust")
            : undefined;
        if (landing) {
          if (step.motion === "hop" && landing.kind === "splash")
            audio.current?.sfx("throw", { pan, gain: 0.7 });
          state.later.push({
            at: landing.start,
            sound: landing.kind === "splash" ? "splash" : "putdown",
            pan,
            gain: heavy ? 1.3 : 0.8,
            trauma: heavy ? 0.25 : 0,
          });
        } else {
          const sound = stepSound(step.motion, write.law);
          if (sound) audio.current?.sfx(sound, { pan });
        }
        // A weighty law takes a beat of stillness before it moves, so you see the island act.
        const weighty =
          write.law !== "visitor" &&
          (WEIGHTY.has(step.motion) || (step.motion === "rise" && heavy));
        const real = performance.now();
        if (weighty && real > state.stillUntil + 250) state.stillUntil = real + 80;
        if (step.motion === "break") shake(0.45);
        if (step.motion === "rise" && heavy) shake(0.4);
        // A fire going out isn't a new word coming in: its hiss plays alone.
        if (write.kind === "rewrite" && write.law !== "doused" && write.law !== "out") {
          audio.current?.chime(write.line);
          const kind = kindOf(WORLD, write.word);
          audio.current?.voice(voiceOf(kind.name, kind.flags));
        }
        // A change off screen pulls the camera toward it for a moment, unless it's looking right at something. An open
        // crate's piece is the puzzle, so the view looks right at each change to it that isn't in your hands.
        const far = Math.hypot(step.to.x - state.camera.x, step.to.y - state.camera.y) > 150;
        const held = state.focus?.full && g.now < state.focus.until;
        const piece =
          step.motion !== "hop" &&
          step.motion !== "toss" &&
          !!state.crates?.open &&
          !!state.crates.out?.pieces.includes(write.line);
        // While a cause line is said, the view stays where it happened.
        if (!(state.focus?.said && g.now < state.focus.until) && (piece || (far && !held)))
          state.focus = { x: step.to.x, y: step.to.y, until: g.now + 1400, full: piece };
        // Something you did makes a reaction still waiting about the moment before old news. A note that this
        // very change came from outside the island isn't old.
        if (write.law === "visitor") {
          state.queue = state.queue.filter((line) => line.beat !== null || line.text === MOVED);
          state.laws.clear();
          state.told.clear();
        }
        const out = state.crates?.out;
        const mine = !!out?.pieces.includes(write.line);
        // The draught counts on any line: the beach's other sticks can meet it.
        if (mine || write.law === "draught") state.laws.add(write.law);
        let topic = stepReaction(write, step.motion, step.fromWord, g.thing(write.line), WORLD);
        if (topic === "gull-took") topic = gullOnce();
        // A light washing home is worth a word once, while a bottle wants something on Gull Rock.
        if (topic === "light-home") {
          const asked = state.bottles?.open && state.bottles.message?.rock;
          topic = asked && !state.toldCurrent ? topic : null;
          if (topic) state.toldCurrent = true;
        }
        // A crate's embers that burn out its nest are meant to go out, where its plan burns embers.
        if (topic === "embers-out" && mine && CRATE_LINES[out!.crate - 1]?.embers) topic = null;
        // A word the island doesn't know is said even over a beat's intro, and its card follows its line until the
        // island knows the word.
        if (write.kind === "rewrite")
          setParcel((card) =>
            card?.line !== write.line
              ? card
              : kindOf(WORLD, write.word).known
                ? null
                : { line: write.line, word: write.word },
          );
        if (write.kind === "rewrite" && write.law === "visitor" && !kindOf(WORLD, write.word).known)
          say(reaction("parcel", write.word), true);
        else if (topic) say(reaction(topic));
        // Why an open crate went wrong, checked at every step while it's open, so no quick change drops it. The view rests there.
        if (out && state.crates?.open) {
          const after = new Island(applyWrite([...g.scene.things], write), WORLD);
          const cause = causeOf(out, after, state.laws, write, step.fromWord);
          // As the caption shows it, so H and the queue find it on a phone too.
          const shown = cause && phoneWords(cause);
          if (shown && shown !== state.wrong && !state.causes.has(shown)) {
            say(cause, write.law === "visitor", state.beat);
            state.focus = { ...step.to, until: g.now + readMs(cause), full: true, said: true };
          }
          if (cause && shown) {
            state.told.add(cause);
            state.causes.add(shown);
          }
          // A wrong not said yet that the island no longer shows, as when an Undo edit lands behind a long line, is dropped,
          // and can be said if it comes back.
          else if (state.wrong) {
            const wrong = state.wrong;
            if (state.queue.some((line) => line.text === wrong)) state.causes.delete(wrong);
            state.queue = state.queue.filter((line) => line.text !== wrong);
          }
          state.wrong = shown;
        }
        break;
      }
      case "say":
        // The board reads until you do something; it never holds up what the island says next.
        if (event.topic === "board") say(BOARD, true);
        else if (event.topic === "tock") meetTock();
        else if (event.topic === "chart") {
          // Wren's reply holds the view until the list is up, so the board waits for it, as H does.
          if (state.lookWest || state.listAfter) break;
          const pieces = state.crates?.kept.length ?? 0;
          if (pieces) {
            say(chartRead(pieces), true);
            setChartOpen(true);
          } else setBook(true);
        } else say(reaction(event.topic, event.detail), true);
        // A move from the table, while a crate is open, takes its best mark.
        if (event.topic === "moved") {
          const open = state.crates?.open ? state.crates.out : null;
          if (open?.fair) askLedger({ op: "forfeit", crate: open.crate });
        }
        break;
      case "sfx":
        audio.current?.sfx(event.name as Sfx);
        break;
      case "region":
        break;
      case "refused":
        audio.current?.sfx("refused");
        say(reaction("refused"), true);
        break;
      case "rewrite-asked":
        break;
      case "parcel":
        audio.current?.sfx("parcel");
        setParcel({ line: event.line, word: event.word });
        break;
    }
  };

  function shake(amount: number) {
    const state = ui.current;
    state.trauma = Math.min(1, state.trauma + amount);
  }

  // The frame loop. The island runs on its own clock, which stands still while a weighty law holds its beat. Its
  // first frame draws as the canvas mounts, so the page never paints an empty night. The island moves on every
  // display frame, but draws at the pace it needs: see pace.ts. It stops while the page is hidden.
  useLayoutEffect(() => {
    let frame = 0;
    let opening: Frame | null = null;
    // The opening is still: it draws again only when the canvas's size or scale changes.
    let openingAt = "";
    let last = performance.now();
    let clock = last;
    let input = Number.NEGATIVE_INFINITY;
    const pace = new Pace();
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const element = canvas.current;
    const overlay = overlayCanvas.current;
    let ctx: CanvasRenderingContext2D | null = null;
    let over: CanvasRenderingContext2D | null = null;
    // The size the canvases were last given, in device pixels, with the scale and the device's pixel ratio.
    let sized = "";
    // The view's size in CSS pixels, read again only when it resizes.
    let cssWidth = overlay?.clientWidth ?? 0;
    let cssHeight = overlay?.clientHeight ?? 0;
    const resized = new ResizeObserver(() => {
      if (!overlay) return;
      cssWidth = overlay.clientWidth;
      cssHeight = overlay.clientHeight;
      pace.now();
    });
    if (overlay) resized.observe(overlay);
    // The light the island turns to next is baked while the page is idle, a band of rows at a time, so lighting the
    // lamp or the sun coming up doesn't stall a frame. A browser without idle callbacks bakes a band every 50 ms.
    let bakedFor = "";
    let baking: Generator<void, void> | null = null;
    const later = (run: (deadline?: IdleDeadline) => void) =>
      window.requestIdleCallback?.(run, { timeout: 1000 }) ?? setTimeout(run, 50);
    const bakeIdle = (deadline?: IdleDeadline): void => {
      while (baking?.next().done === false)
        if ((deadline?.timeRemaining() ?? 0) < 4) return void later(bakeIdle);
      baking = null;
    };
    // A key or the pointer draws the next frame, and every frame for a moment after.
    const poke = () => {
      input = performance.now();
      pace.now();
    };
    const shown = () => {
      if (document.hidden) {
        cancelAnimationFrame(frame);
        frame = 0;
        return;
      }
      if (frame) return;
      last = performance.now();
      pace.now();
      frame = requestAnimationFrame(tick);
    };
    const tick = (time: number) => {
      frame = 0;
      if (document.hidden) return;
      frame = requestAnimationFrame(tick);
      if (!paused.current) step(time);
      else last = time;
    };
    const step = (time: number) => {
      const real = Math.max(0, Math.min(64, time - last));
      last = time;
      const still = time < ui.current.stillUntil;
      const dt = still ? 0 : real;
      clock += dt;
      const now = clock;
      const g = game.current;
      const state = ui.current;
      state.reducedMotion = media.matches;
      if (!element || !overlay) return;
      const dpr = window.devicePixelRatio || 1;
      const width = Math.round(cssWidth * dpr);
      const height = Math.round(cssHeight * dpr);
      const css = Math.max(2, Math.min(4, Math.floor(cssWidth / 300)));
      state.scale = Math.max(1, Math.round(css * dpr));
      // The art is drawn at world size and shown exactly `scale` times larger, from the view's top-left corner, so
      // the browser's upscale lands every world pixel on whole device pixels. Text is drawn over it at full size.
      const artWidth = Math.ceil(width / state.scale);
      const artHeight = Math.ceil(height / state.scale);
      const size = `${width} ${height} ${state.scale} ${dpr}`;
      if (size !== sized) {
        sized = size;
        [overlay.width, overlay.height] = [width, height];
        [element.width, element.height] = [artWidth, artHeight];
        element.style.width = `${(artWidth * state.scale) / dpr}px`;
        element.style.height = `${(artHeight * state.scale) / dpr}px`;
        pace.now();
      }
      ctx ??= element.getContext("2d", { alpha: false });
      over ??= overlay.getContext("2d");
      if (!ctx || !over) return;
      if (!g) {
        // The island's page can start at no size, and its light can't be drawn into nothing.
        if (!width || !height) return;
        const at = `${width}x${height}x${state.scale}`;
        if (at === openingAt) return;
        openingAt = at;
        opening ??= openingScene(WORLD);
        overlay.toggleAttribute("data-clear", !draw(ctx, over, { ...opening, scale: state.scale }));
        restLight();
        return;
      }
      const was = g.visitor.tile;
      g.update(now, dt);
      g.checkFooting();
      if (g.visitor.tile !== was && !g.visitor.crossing && !g.visitor.swimming) {
        const sound = STEP_SOUND[at(g.visitor.tile.x, g.visitor.tile.y)];
        if (sound) audio.current?.sfx(sound, { gain: 0.5 });
      }
      if (state.later.length) {
        for (const later of state.later)
          if (later.at <= now) {
            audio.current?.sfx(later.sound, { pan: later.pan, gain: later.gain });
            if (later.trauma) shake(later.trauma);
          }
        state.later = state.later.filter((later) => later.at > now);
      }
      const island = g.island;
      watch(g, now);
      // The camera follows the visitor a little ahead of where they walk, and leans toward anything the island is
      // busy with off screen. The lead moves only while walking, so the view holds still under a resting cursor.
      const you = g.visitorPoint(now);
      const focus = state.focus && now < state.focus.until ? state.focus : null;
      const facing = STEP[g.visitor.facing];
      const walk = g.moving || g.visitor.path.length > 0;
      const lean = state.reducedMotion ? 1 : walk ? 1 - Math.exp(-dt / 480) : 0;
      const ahead = state.reducedMotion ? 0 : 16;
      state.lead.x += (facing.x * ahead - state.lead.x) * lean;
      state.lead.y += (facing.y * ahead - state.lead.y) * lean;
      // The ending draws the view slowly out toward the beacon and the sea it lights.
      const ending = state.endingAt !== null;
      // Reading the chart looks at its board.
      const card = !walk && state.chartCard?.getBoundingClientRect();
      const target = ending
        ? { x: (you.x + 620) / 2, y: (you.y + 40) / 2 }
        : focus
          ? focus.full
            ? { x: focus.x, y: focus.y }
            : { x: (you.x + focus.x * 2) / 3, y: (you.y + focus.y * 2) / 3 }
          : card
            ? {
                x: CHART_AT.x,
                y: CHART_AT.y - boardDrop(card, overlay.getBoundingClientRect(), state.scale / dpr),
              }
            : { x: you.x + state.lead.x, y: you.y + state.lead.y };
      const ease = state.reducedMotion ? 1 : 1 - Math.exp(-dt / (ending ? 900 : 220));
      state.camera.x += (target.x - state.camera.x) * ease;
      state.camera.y += (target.y - state.camera.y) * ease;
      // Shake follows the square of the trauma left, and fades on real time even while the island holds still.
      state.trauma = Math.max(0, state.trauma - real / 700);
      const jolt = state.reducedMotion ? 0 : state.trauma * state.trauma * 4;
      const camera = jolt
        ? {
            x: state.camera.x + jolt * Math.sin(time / 23) * Math.cos(time / 41),
            y: state.camera.y + jolt * Math.sin(time / 31 + 1),
          }
        : state.camera;
      moveKeeper(g, now, dt);
      state.effects = state.effects.filter((effect) => effect.end > now);
      const k = state.keeper;
      const beat = island.current;
      const keeperAt = walkerAt(k, now);
      const keeperView: KeeperView = {
        x: Math.round(keeperAt.x),
        y: Math.round(keeperAt.y),
        facing: k.facing,
        step: now < k.next && Math.floor(now / 160) % 2 ? 1 : 0,
        pose:
          beat === 7
            ? "look-up"
            : beat === 1 && !state.barrelBurst
              ? "wave"
              : BEATS[beat]!.steps[stepOf(BEATS[beat]!, island, state.opened)]?.open
                ? "point"
                : "stand",
        alpha: k.alpha,
      };
      if ((TOUCH || cssWidth < 680 || state.inset) && time - state.insetAt > 250) {
        state.insetAt = time;
        state.inset = topCover(overlay, state.scale / dpr);
      }
      // The view's top-left corner and scale, for scripts that click a tile the way a player would.
      const corner = worldPoint(0, 0, state, overlay);
      const view = `${Math.round(corner.x)},${Math.round(corner.y)},${state.scale}`;
      if (element.dataset.view !== view) element.dataset.view = view;
      // Anything moving, easing or fading draws every frame; an island at rest draws at the resting pace.
      const busy =
        time - input < 250 ||
        walk ||
        g.visitor.crossing !== null ||
        !g.scene.settled ||
        now < k.next ||
        g.bumpLean(now) > 0 ||
        focus !== null ||
        state.trauma > 0 ||
        state.effects.length > 0 ||
        state.endingAt !== null ||
        Math.abs(target.x - state.camera.x) + Math.abs(target.y - state.camera.y) > 0.05 ||
        now - g.gullAlert < 2600 ||
        (state.landing > 0 && now - state.landing < KEEP_LANDS) ||
        lightSettling(now);
      if (!pace.due(time, busy)) return;
      const started = performance.now();
      const drew = draw(ctx, over, {
        game: g,
        island,
        keeper: keeperView,
        stars: state.stars,
        preview: state.barrelBurst && state.step <= 1 && beat === 1 ? preview.current : undefined,
        waypoint:
          state.barrelBurst &&
          !state.bottles?.active &&
          !state.crates &&
          !state.picking &&
          g.settledIsland &&
          beat <= 2
            ? waypoint(island)
            : null,
        effects: state.effects,
        labels: state.labels || state.picking,
        reducedMotion: state.reducedMotion,
        barrelBurst: state.barrelBurst,
        ending: state.endingAt !== null,
        camera,
        scale: state.scale,
        inset: state.inset,
        shelf: state.bottles,
        chart: state.crates?.kept.length ?? 0,
        landing: state.landing ? Math.min(1, (now - state.landing) / KEEP_LANDS) : 1,
        // Lit, answering Gull Rock, then with a boat under it: one more each chapter, after its last beat, once the view
        // turns west. Before that, the last look's start would set the new stage's boat in place, to jump back.
        westLight: westStage(
          state.crates?.kept.length ?? 0,
          now >= state.tideAfter && !state.lookWest,
        ),
        westFrom: state.westFrom,
        dusk:
          (state.crates?.kept.length ?? 0) >= 2 * CHAPTER &&
          state.westFrom > 0 &&
          now < state.westFrom + westLook(state.crates!.kept.length),
        opened: state.crates?.open ? state.crates.out!.line : null,
        carryingCrate:
          !!state.crates?.out &&
          !state.crates.open &&
          g.heldThing()?.line === state.crates.out.line,
        // Once chapter one is kept, and no more than the season has crates left for.
        waiting:
          state.heard?.on && (state.crates?.kept.length ?? 0) >= CHAPTER
            ? Math.min(state.heard.arrivals.length, CRATES.length - (state.crateLog?.length ?? 0))
            : 0,
        tockAwake: state.tockAwake,
      });
      // An empty overlay is hidden, so the page doesn't blend a clear canvas over the art every frame.
      overlay.toggleAttribute("data-clear", !drew);
      if (TOUCH && g) {
        const next = actionOf(g);
        if (next !== state.action) setAction((state.action = next));
      }
      pace.drew(time, performance.now() - started);
      const next = nextLight(island, state.barrelBurst);
      const key = JSON.stringify(next);
      if (key !== bakedFor) {
        // One run of idle callbacks bakes at a time, for as long as there is something to bake.
        if (!baking) later(bakeIdle);
        bakedFor = key;
        baking = next && bakeAhead(...next, 24);
      }
    };
    step(last);
    if (!document.hidden) frame = requestAnimationFrame(tick);
    // Sound's noise is made while the page is idle after its first frame, so the first key doesn't wait for it.
    prewarmIslandAudio();
    document.addEventListener("visibilitychange", shown);
    window.addEventListener("keydown", poke, true);
    window.addEventListener("pointerdown", poke, true);
    window.addEventListener("pointermove", poke, true);
    return () => {
      cancelAnimationFrame(frame);
      baking = null;
      resized.disconnect();
      document.removeEventListener("visibilitychange", shown);
      window.removeEventListener("keydown", poke, true);
      window.removeEventListener("pointerdown", poke, true);
      window.removeEventListener("pointermove", poke, true);
    };
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- the loop reads everything it needs through refs
  }, []);

  // Once the island settles, the keeper and the beat catch up with it.
  function watch(g: Game, now: number) {
    const state = ui.current;
    const settled = g.settledIsland;
    // New lines wash up with a swell, wherever they land. Only a change in the scene's things can bring one.
    const things = g.scene.things;
    if (things !== state.linesOf) watchLines(g, things, now);
    // Where each thing was drawn, refilling last frame's map rather than making a new one.
    const drawn = state.drawnSpare;
    drawn.clear();
    for (const shown of g.shown) {
      const at = state.drawn.get(shown.line);
      if (at) {
        at.x = shown.x;
        at.y = shown.y;
        drawn.set(shown.line, at);
      } else drawn.set(shown.line, { x: shown.x, y: shown.y });
    }
    state.drawnSpare = state.drawn;
    state.drawn = drawn;
    // The bottles as they loaded, so a reload doesn't read the open bottle aloud again.
    if (state.log) state.bottles ??= bottles(g.island, state.log);
    if (!settled) return;
    watchSettled(g, settled, now);
  }

  function watchLines(g: Game, things: readonly Thing[], now: number) {
    const state = ui.current;
    state.linesOf = things;
    const lines = new Map(things.map((thing) => [thing.line, thing.where]));
    for (const thing of things) {
      const was = state.lines.get(thing.line);
      // Gone off the map with a kept crate: a sparkle where it was.
      if (was !== undefined && isSpot(was) && !isSpot(thing.where)) {
        const last = state.drawn.get(thing.line);
        if (last) state.effects.push({ kind: "sparkle", ...last, start: now, end: now + 600 });
        continue;
      }
      if (was !== undefined && (isSpot(was) || !isSpot(thing.where))) continue;
      const shown = g.shown.find((s) => s.line === thing.line);
      if (shown) {
        state.effects.push({ kind: "swell", x: shown.x, y: shown.y, start: now, end: now + 520 });
        state.focus = { x: shown.x, y: shown.y, until: now + 1400 };
      }
      audio.current?.sfx("washup");
      const kind = kindOf(WORLD, thing.word);
      audio.current?.voice(voiceOf(kind.name, kind.flags));
      if (!kind.known) say(reaction("parcel", thing.word));
      else if ((kind.name === "sun" || kind.name === "moon") && thing.line !== 6)
        say(reaction("toy", kind.name));
    }
    state.lines = lines;
  }

  // Once the island settles, the keeper and the beat catch up with it.
  function watchSettled(g: Game, settled: Island, now: number) {
    const state = ui.current;
    const before = state.settled;
    state.settled = settled;
    const crating = (state.crates?.kept.length ?? 0) > 0;
    if (before) {
      let topic = noticeChange(before, settled);
      if (topic === "gull-took") topic = gullOnce();
      if (topic && !(crating && topic === "embers-early"))
        say(topic.startsWith("sky:") ? reaction("sky", topic.slice(4)) : reaction(topic));
      state.gullSaid = false;
      // Chapter one's title and reminders are its own: a crate that takes the torch or the key doesn't replay them.
      if (!before.lampLit && settled.lampLit && state.reached === 1 && !crating) {
        setTitle(true);
        setShine(true);
        window.setTimeout(() => setTitle(false), 4200);
      }
      for (const index of settled.undone)
        if (!before.undone.includes(index) && !crating) say(BEATS[index]!.again);
      if (settled.current > before.current) audio.current?.resolve();
      // Each of the island's big moments is heard, seen where it happens, and felt.
      const cue = (sound: Sfx, is: boolean, was: boolean, trauma = 0) => {
        if (!is || was) return false;
        audio.current?.sfx(sound);
        shake(trauma);
        return true;
      };
      const flash = (kind: Effect["kind"], at: { x: number; y: number }) =>
        state.effects.push({ kind, ...at, start: now, end: now + 700 });
      const lamp = { x: SPOT_TILES.lamp.x * TILE + 16, y: 24 * TILE + 6 };
      const beacon = { x: SPOT_TILES.beacon.x * TILE + 16, y: 3 * TILE };
      const gate = { x: GATE_TILE.x * TILE + 8, y: GATE_TILE.y * TILE + 8 };
      if (cue("lamp-roar", settled.lampLit, before.lampLit, 0.35)) flash("burst", lamp);
      if (cue("gate-open", settled.gateOpen, before.gateOpen, 0.25)) flash("puff", gate);
      cue("gate-shut", !settled.gateOpen, !before.gateOpen, 0.15);
      if (cue("beacon-lit", settled.beacon.lit, before.beacon.lit, 0.5)) flash("burst", beacon);
      if (cue("beacon-aim", settled.beacon.aimed, before.beacon.aimed, 0.2))
        flash("sparkle", beacon);
      cue("grey-dawn", settled.light === "grey", before.light === "grey");
      cue("dawn", settled.light === "morning", before.light === "morning", 0.3);
    }
    const scene = {
      light: settled.light,
      layers: settled.lampLit ? 2 : 1,
      region: settled.region,
    } as const;
    const key = `${scene.light} ${scene.layers} ${scene.region}`;
    if (audio.current && key !== state.scene) {
      state.scene = key;
      audio.current.setScene(scene);
    }
    const current = settled.current;
    if (current !== state.beat) {
      state.beat = current;
      state.hint = 0;
      state.step = -1;
      // Back at a beat already done, its buttons were pressed before.
      state.opened = current > state.reached ? -1 : Infinity;
      state.reached = Math.max(state.reached, current);
      const beat: Beat = BEATS[current]!;
      // Only the first barrel burst introduces the lamp. An approval may begin a later beat.
      const loaded = !before && (current === 1 || !state.turned || current >= 8);
      // The beats before a load were said too, so one that comes undone later says its again line.
      if (!before) for (let each = 0; each < current; each++) state.introduced.add(each);
      if (state.introduced.has(current)) {
        if (!crating) say(beat.again, false, current);
      } else if (state.barrelBurst) {
        state.introduced.add(current);
        if (!loaded && !crating) say(beat.intro, false, current, true);
      }
      // The closing card follows the morning you make, not a load that's already morning, and not one undone since.
      if (current === 8 && before && before.current < 8 && !crating) {
        setHeld(true);
        state.endingAt = now;
        window.clearTimeout(endingTimer.current);
        endingTimer.current = window.setTimeout(() => reveal(), MORNING_MS);
      }
      if (current < 8 && endingTimer.current) reveal();
      // At morning, loaded or made, the island reads the work summary, so its card can offer the switch.
      if (current === 8) look(true);
      const k = state.keeper;
      const path = findPath(tileOf(k), beat.at, settled.ground);
      if (path && path.length < 40) k.path = path;
      else {
        k.path = [];
        k.alpha = 0;
        k.x = beat.at.x * TILE + 8;
        k.y = beat.at.y * TILE + 8;
        k.next = 0;
      }
    }
    const step = stepOf(BEATS[current]!, settled, state.opened);
    // The player is ahead of the keeper: the story goes on at reading pace instead of waiting for Next.
    if (state.step >= 0 && step > state.step) {
      state.release += step - state.step;
      audio.current?.sfx("tick", { gain: 0.8 });
    }
    state.step = step;
    const done = doneSteps(BEATS[current]!, settled);
    setGuide((was) =>
      was?.island === settled && was.step === step && was.done === done
        ? was
        : { island: settled, beat: current, step, done },
    );
    // After the beat, so a beat's intro on a reload queues ahead of the bottle instead of replacing it.
    watchBottles(settled);
    watchCrates(settled, now);
    if (state.hintWanted) hintLater.current();
  }

  function moveKeeper(g: Game, now: number, dt: number) {
    const k = ui.current.keeper;
    if (k.alpha < 1) k.alpha = Math.min(1, k.alpha + dt / 550);
    walkKeeper(k, now);
    // Done walking, the keeper turns to face you.
    if (!k.path.length && now >= k.next) {
      const you = g.visitorPoint(now);
      const dx = you.x - k.x;
      const dy = you.y - k.y;
      k.facing = Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? "right" : "left") : dy > 0 ? "down" : "up";
    }
  }

  function tileOf(point: { x: number; y: number }): Tile {
    return { x: Math.floor(point.x / TILE), y: Math.floor(point.y / TILE) };
  }

  // The first press: unlock sound, burst the barrel or turn the page, and start.
  const begin = useCallback(() => {
    // The ledger has not loaded yet, so the opening would play over an empty sea.
    if (!things) return;
    const state = ui.current;
    audio.current ??= createIslandAudio();
    void audio.current.unlock();
    if (!started) setStarted(true);
    // A page turn's press only starts the island; the game, made next, plays the turn.
    if (turning.current) return;
    if (!state.barrelBurst) {
      state.barrelBurst = true;
      setBurst(true);
      const g = game.current;
      const barrel = SPOT_TILES.barrel;
      state.effects.push({
        kind: "burst",
        x: barrel.x * TILE + 8,
        y: barrel.y * TILE + 8,
        start: g?.now ?? 0,
        end: (g?.now ?? 0) + 600,
      });
      audio.current.sfx("burst");
      shake(0.5);
      const current = g?.island.current ?? 1;
      state.introduced.add(current);
      say(BEATS[current]!.intro, false, current, current !== 1);
    }
  }, [started, say, things]);

  const openRecord = useCallback(
    (line: number) => {
      const state = ui.current;
      // Opening a step's record, from its button or on the island, does that step.
      const beat = state.beat;
      const step = BEATS[beat]?.steps.findIndex((each) => each.open?.record === line) ?? -1;
      return openThings({ record: line }).then((opened) => {
        if (!opened || state.beat !== beat) return opened;
        state.opened = Math.max(state.opened, step);
        if (!AWAY && step < 0) say(`Line ${line}. Click the record title to edit its Word.`, true);
        return true;
      });
    },
    [openThings, say],
  );
  const rewrite = useCallback(() => {
    const g = game.current;
    if (!g) return;
    // A finger has no hover: Rewrite shows every line, and the next tap picks the thing.
    if (TOUCH) {
      const picking = !ui.current.picking;
      ui.current.picking = picking;
      setPicking(picking);
      if (picking) say("Tap any item to rewrite it.", true);
      return;
    }
    const line = g.hover ?? g.reachableLine() ?? g.heldThing()?.line ?? null;
    if (line === null)
      say("Point at an item first, then press R to open its record in Things.", true);
    else openRecord(line);
  }, [openRecord, say]);

  // The card follows the ledger, the keeper reads each bottle as it lands, and a solve rings the bell.
  function watchBottles(settled: Island) {
    const state = ui.current;
    if (!state.log) return;
    const last = state.bottles;
    const now = bottles(settled, state.log);
    state.bottles = now;
    const key = `${now.active} ${now.read} ${now.open?.line} ${now.changes}`;
    if (key !== state.bottleKey) {
      state.bottleKey = key;
      setBottle(now.active ? now : null);
    }
    if (now.open?.line !== last?.open?.line) state.hint = 0;
    if (now.open) setResult(null);
    // A message on Gull Rock comes true there: the view goes to the rock while the bottle empties, and stays
    // until the keeper has said so.
    const g = game.current;
    const rock = SPOT_TILES.ledge;
    const toRock = (ms: number) => {
      if (g)
        state.focus = { x: rock.x * TILE + 8, y: rock.y * TILE + 8, until: g.now + ms, full: true };
    };
    if (now.message?.rock && now.next?.op === "empty" && last?.next?.op !== "empty") toRock(1800);
    if (last && now.read > last.read) {
      if (MESSAGES[now.read - 1]!.rock) toRock(2500);
      // A bottle rewritten into its own answer is gone once it's read.
      const self = last.open && kindOf(WORLD, last.open.word).name !== SEALED;
      const solved = self ? BOTTLE_SELF : BOTTLES[now.read - 1]!.solved;
      say(now.read === MESSAGES.length ? [solved, BOTTLES_DONE] : solved, true);
      const took = now.took[now.read - 1] ?? 0;
      const par = MESSAGES[now.read - 1]!.par;
      setResult(`Bottle ${now.read}: ${changeCount(took)} (Par ${par}) · ${verdict(took, par)}`);
      audio.current?.sfx("bell");
      audio.current?.resolve();
    } else if (now.open && now.open.line !== last?.open?.line)
      say(now.stale ? [BOTTLES[now.read]!.read, BOTTLE_STALE] : BOTTLES[now.read]!.read);
    else if (now.stale && !last?.stale) say(BOTTLE_STALE, true);
    askLedger(now.next);
  }

  // After the bottles, crates: the keeper reads each as it opens, names what keeps one shut, and the bell rings when
  // one's kept.
  function watchCrates(settled: Island, time: number) {
    const state = ui.current;
    const bottlesRead = state.bottles?.read === MESSAGES.length;
    if (!state.crateLog || !bottlesRead) return;
    const last = state.crates;
    const now = crates(
      settled,
      state.crateLog,
      bottlesRead,
      LAWS_DIGEST,
      AWAY ? ON_COMPUTER.stale : null,
    );
    state.crates = now;
    const key = `${now.out?.crate} ${now.open} ${now.carried} ${now.out?.fair} ${now.kept.length} ${now.blocked} ${now.next?.op}`;
    if (key !== state.crateKey) {
      state.crateKey = key;
      setCrate(now);
    }
    if (last) {
      const out = now.out;
      const box = out && settled.line(out.line);
      const tag = out && state.tags.get(out.crate);
      if (out && box && out.crate !== last.out?.crate)
        say(crateArrives(box.where, tag ? broughtBy(tag) : undefined));
      // Picked up, the keeper names where it opens.
      else if (now.carried && !last.carried) say(CRATE_LAND, true);
      else if (out && now.open && !last.open) {
        // The lid comes off with a pop, and the pieces wash out where they land.
        audio.current?.sfx("burst");
        shake(0.2);
        const lid = game.current?.shown.find((shown) => shown.line === out.line);
        if (lid)
          state.effects.push({ kind: "burst", x: lid.x, y: lid.y, start: time, end: time + 600 });
        const note = CRATE_LINES[out.crate - 1]!.read;
        const read = typeof note === "string" ? note : note(settled);
        // Said as the beat's own line, so a reaction to something picked up as it lands doesn't replace it.
        say(read, true, state.beat);
        state.hint = 0;
        state.causes.clear();
        // The view goes to what the crate is about while the keeper reads it, out from under the card.
        const g = game.current;
        const spot = now.crate!.pieces[now.crate!.goal[0]![0]]![1];
        const at = isSpot(spot) && spot !== "pack" ? SPOT_TILES[spot] : null;
        if (g && at)
          state.focus = {
            x: at.x * TILE + 8,
            y: at.y * TILE + 8,
            until: g.now + readMs(read),
            full: true,
          };
      } else if (out && !out.fair && last.out?.fair) say(CRATE_FORFEIT, true);
      if (now.kept.length > last.kept.length) {
        const done = now.kept.at(-1)!;
        // Where the goal's piece really ended up, as it was the moment before it was kept: of the pieces packed alike,
        // the one that stood where the goal asks.
        const { index, area } = goalOf(done);
        const packed = CRATES[done.crate - 1]!.pieces;
        const opened = last.out?.pieces ?? done.pieces;
        const piece =
          opened.find(
            (line, each) =>
              packed[each]![0] === packed[index]![0] &&
              !!AREAS[area]?.includes(state.seen.get(line) ?? ""),
          ) ?? opened[index];
        const lines = solvedLines(
          done,
          (piece !== undefined && state.seen.get(piece)) || undefined,
        );
        say(lines, true);
        audio.current?.sfx("bell");
        audio.current?.resolve();
        // A chart read at the board gives way to the kept card.
        setChartOpen(false);
        keepBeat(now.kept.length, lines, time);
      }
    } else if (now.next?.op === "stow") {
      // A kept crate is stowed once its beat has played, so a load that finds it waiting missed the beat: it plays now.
      const lines = solvedLines(now.kept.at(-1)!);
      say(lines);
      keepBeat(now.kept.length, lines, time);
    } else if (chapterEnd(now.kept.length) && !now.out) {
      // A load after a chapter's last beat finds the chart on its board, not the list of every crate kept, and the
      // island a moment before the light west of the rock.
      setCratesShelved(now.kept.length);
      state.cratesShelved = now.kept.length;
      state.tideAfter = time + 1500;
    }
    // After the last beat, the view turns west, to the light Wren wrote about.
    if (state.lookWest && time >= state.lookWest) {
      state.lookWest = 0;
      const kept = now.kept.length;
      state.listAfter = time + westLook(kept);
      lookWest();
      // Said as well as shown, so the reply reaches a player with reduced motion, or looking away.
      say(WREN_LAST[kept / CHAPTER - 1]!, true);
    }
    if (state.listAfter && time >= state.listAfter) {
      state.listAfter = 0;
      setWestAhead(false);
      if (now.kept.length === CHAPTER) {
        // Wren's invitation only once work can reach the island; the chart offers the switch until then.
        const heard = state.heard;
        say(
          AWAY
            ? ON_COMPUTER.crates(CHAPTER + 1)
            : !heard?.on
              ? WORK_HANDOVER[0]!
              : heard.arrivals.length
                ? WORK_READY
                : WORK_HANDOVER,
        );
        look(true);
      }
    }
    // Where each open crate's piece last stood on the map, for the line that names it once it's kept.
    if (now.open)
      for (const line of now.out!.pieces) {
        const thing = settled.line(line);
        if (thing && isSpot(thing.where)) state.seen.set(line, thing.where);
      }
    if (now.blocked && now.blocked !== state.blocked) say(now.blocked, true);
    state.blocked = now.blocked;
    // The pieces stay out for a keep's beat, the last one's turn west included; the first crate waits for the bottles'
    // list to be put away.
    const beat = time >= state.tideAfter && !state.lookWest && !state.listAfter;
    // Wren's helper repacks once the crate's read line is done, so the change is seen to happen.
    const wait =
      (now.next?.op === "pack" && (state.showing !== null || state.queue.length > 0)) ||
      (now.next?.op === "stow" && !beat) ||
      (now.next?.op === "tide" &&
        !(
          beat &&
          (chapterEnd(now.kept.length)
            ? state.cratesShelved === now.kept.length
            : state.shelved || now.kept.length > 0)
        ));
    if (wait) return;
    const next = now.next;
    if (next?.op !== "tide") return askLedger(next);
    const tide = workTide(next.crate - 1, false, state.heard);
    if (tide.do === "tide") askLedger(next);
    else if (tide.do === "bring") bring(next);
    // After each keep's beat, and on a load with no crate in, the island looks for work.
    else if (state.lookedFor !== next.crate) {
      state.lookedFor = next.crate;
      look(true);
    }
  }

  // A crate for an arrival: the island reads the summary again, since the switch may have gone off since the last
  // look, then the tide brings the crate as the table's would, and the arrival is marked seen. A crash in between
  // leaves the arrival waiting, so it brings one crate more later, and nothing is lost.
  function bring(call: CrateCall) {
    const state = ui.current;
    // Brought already, and its row not read back yet: the next arrival waits for the next crate.
    if (state.bringing || state.tags.has(call.crate)) return;
    state.bringing = true;
    void (client.workSummary?.({ after: 0 }) ?? Promise.resolve<WorkSummary>({ on: false }))
      .catch((): WorkSummary => ({ on: false }))
      .then((answer) => {
        hear(answer);
        const tide = workTide(call.crate - 1, false, state.heard);
        const arrival = tide.do === "bring" ? tide.arrival : undefined;
        const sent =
          arrival &&
          askLedger(call, (ok) => {
            state.bringing = false;
            if (!ok) {
              state.tags.delete(call.crate);
              setTags(new Map(state.tags));
              return;
            }
            state.acked = Math.max(state.acked, arrival.id);
            if (state.heard?.on) hear(state.heard);
            void client.workSummary?.({ after: arrival.id }).then(hear, () => {});
          });
        // Not sent, as while the last refusal settles: try again in a moment.
        if (!sent) {
          if (arrival) window.setTimeout(() => (state.bringing = false), 1500);
          else state.bringing = false;
          return;
        }
        state.tags.set(call.crate, arrival);
        setTags(new Map(state.tags));
      });
  }

  // A keep's beat: the view goes to the chart, the newest piece drops onto it, and the next crate, or the last one's
  // turn west, waits until the keeper has read what the piece shows.
  function keepBeat(kept: number, lines: readonly string[], time: number) {
    const state = ui.current;
    const g = game.current;
    const read = lines
      .filter((line) => !CHAPTER_DONE.includes(line))
      .reduce((ms, line) => ms + readMs(line), 0);
    const beat = Math.max(KEEP_BEAT, read);
    if (g) {
      const cell = chartCell(kept - 1);
      state.landing = g.now;
      state.focus = { ...CHART_AT, until: g.now + beat, full: true };
      state.later.push({ at: g.now + KEEP_LANDS, sound: "putdown", pan: 0, gain: 1, trauma: 0 });
      state.effects.push({
        kind: "sparkle",
        ...cell,
        start: g.now + KEEP_LANDS,
        end: g.now + KEEP_LANDS + 900,
      });
    }
    state.tideAfter = time + beat;
    if (chapterEnd(kept)) {
      state.lookWest = state.tideAfter;
      setWestAhead(true);
    }
  }

  function lookWest() {
    const g = game.current;
    if (!g) return;
    const kept = ui.current.crates?.kept.length ?? 0;
    ui.current.westFrom = g.now;
    ui.current.focus = { ...westView(kept), until: g.now + westLook(kept), full: true };
    // Wren's reply sounds only while the west light answers; the last look is at the boat coming in.
    if (kept > CHAPTER && kept < CRATES.length) audio.current?.sfx("west-reply", { pan: -0.65 });
  }

  // The island opens and empties its bottles, and brings, opens and keeps its crates, through the ledger, one write
  // at a time. A refused write is tried again after a moment, on whatever the island looks like then.
  function askLedger(call: BottleCall | CrateCall | null, done?: (ok: boolean) => void): boolean {
    const state = ui.current;
    const key = JSON.stringify(call);
    if (!call || state.asking || key === state.asked) return false;
    state.asking = true;
    const { op, ...input } = call;
    // Pack is an edit: it writes the helper's word on a thing the way a rewrite does, marked as the helper's.
    const sent =
      call.op === "pack"
        ? {
            id: call.id,
            expectedVersion: call.expectedVersion,
            values: { [WORD]: call.word },
            helper: true,
          }
        : input;
    client.invoke(op, sent, `${op}:${crypto.randomUUID()}`).then(
      () => {
        state.asked = key;
        state.asking = false;
        done?.(true);
      },
      () => {
        state.asked = key;
        state.asking = false;
        done?.(false);
        window.setTimeout(() => {
          if (state.asked === key) state.asked = "";
        }, 1500);
      },
    );
    return true;
  }

  const hint = useCallback(() => {
    const g = game.current;
    if (!g) return;
    const state = ui.current;
    state.hintWanted = !g.settledIsland;
    if (state.hintWanted) return;
    const shelf = state.bottles;
    const out = state.crates?.out;
    const cut = cutOff(g.island);
    if (cut) return say(cut, true);
    if (out && state.crates?.open && state.crates.blocked) return say(state.crates.blocked, true);
    if (out && state.crates?.open) {
      // Why it went wrong comes first, and so does the helper's repack: H waits behind them, then answers the island
      // as it is.
      const said = [state.showing, ...state.queue.map((line) => line.text)];
      state.hintWanted =
        (!!state.wrong && said.includes(state.wrong)) || state.crates.next?.op === "pack";
      if (!state.hintWanted) say(crateHint(out, g.island, state), true);
      return;
    }
    if (out) {
      const where = g.thing(out.line)?.where;
      const carried = !where || where === "pack";
      const tag = state.tags.get(out.crate);
      const line = carried ? CRATE_LAND : crateArrives(where, tag && broughtBy(tag));
      return say(state.crates?.blocked ?? line, true);
    }
    const kept = state.crates?.kept.length ?? 0;
    const tide = workTide(state.crateLog?.length ?? 0, false, state.heard);
    const over = g.now >= state.tideAfter && !state.lookWest && !state.listAfter;
    if (over && (tide.do === "wait" || tide.do === "switch"))
      return say(
        AWAY ? ON_COMPUTER.crates(tide.crate) : workWaits(tide.crate, tide.do === "wait"),
        true,
      );
    if (chapterEnd(kept)) {
      // The last keep's beat turns the view west itself, once the light is lit, and holds it there for the reply.
      // A look already under way plays out, so its light and sound stay in step.
      const looking = state.westFrom > 0 && g.now < state.westFrom + westLook(kept);
      if (g.now < state.tideAfter || state.lookWest || state.listAfter || looking) return;
      lookWest();
      return say(WREN_LAST[kept / CHAPTER - 1]!, true);
    }
    // Between crates, the keeper is reading the kept one's piece and the next is on its way.
    if (kept) return;
    if (shelf?.active && shelf.read < MESSAGES.length) {
      const hints = shelf.open ? BOTTLES[shelf.read]!.hints : [BOTTLE_WAITING];
      say(hints[Math.min(state.hint, hints.length - 1)]!, true);
      state.hint = Math.min(state.hint + 1, hints.length);
      return;
    }
    const beat = BEATS[g.island.current]!;
    state.hint = Math.max(state.hint, beat.hintFrom?.(g.island) ?? 0);
    const text = beat.hints[Math.min(state.hint, beat.hints.length - 1)];
    state.hint = Math.min(state.hint + 1, beat.hints.length);
    say(text ?? null, true, g.island.current);
  }, [say]);
  useEffect(() => {
    hintLater.current = hint;
  }, [hint]);

  // Put the chart's card away. A read at the board comes back at the board; the list of every crate kept, once put
  // away, doesn't come back by itself. A read during the last beat is a read at the board: the list still comes.
  const closeChart = useCallback(() => {
    setChartOpen(false);
    const state = ui.current;
    const finale = state.lookWest || state.listAfter;
    const kept = state.crates?.kept.length ?? 0;
    if (state.chartCard && chapterEnd(kept) && !finale) {
      setCratesShelved(kept);
      state.cratesShelved = kept;
    }
  }, []);
  const chartCard = useCallback((element: HTMLElement | null) => {
    ui.current.chartCard = element;
  }, []);

  useEffect(() => {
    const down = (event: KeyboardEvent) => {
      if (paused.current || (event.target instanceof Element && event.target.closest("dialog")))
        return;
      // Escape puts the chart and the cards away, even from their own buttons, and returns focus to the canvas.
      if (event.code === "Escape") {
        closeChart();
        setParcel(null);
        setTockCard(null);
        setProblemsDismissed(true);
        if (
          event.target instanceof HTMLElement &&
          event.target.closest(".island-chart, .island-parcel, .island-tock, .island-problems")
        ) {
          canvas.current?.focus();
          return;
        }
      }
      if (
        event.target instanceof HTMLElement &&
        event.target.closest("input, textarea, button, summary")
      )
        return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (!ui.current.barrelBurst || !started) {
        begin();
        event.preventDefault();
        return;
      }
      audio.current ??= createIslandAudio();
      void audio.current.unlock();
      const g = game.current;
      if (!g) return;
      const direction = KEYS[event.code];
      if (direction) {
        event.preventDefault();
        if (!event.repeat) {
          g.press(direction);
          closeChart();
        }
        fold();
        return;
      }
      if (event.repeat) return;
      switch (event.code) {
        case "KeyE":
        case "Space":
          event.preventDefault();
          g.interact();
          break;
        case "Enter":
        case "NumpadEnter":
          event.preventDefault();
          if (!skipToMorning()) {
            ui.current.next = true;
            stepCaption();
          }
          break;
        case "KeyR":
          rewrite();
          break;
        case "KeyQ":
          ui.current.labels = !ui.current.labels;
          break;
        case "KeyH":
          hint();
          break;
        case "KeyM":
          audio.current.muted = !audio.current.muted;
          setMuted(audio.current.muted);
          break;
      }
    };
    const up = (event: KeyboardEvent) => {
      const direction = KEYS[event.code];
      if (direction) game.current?.release(direction);
    };
    const blur = () => game.current?.releaseAll();
    const hidden = () => audio.current?.setHidden(document.hidden);
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    window.addEventListener("blur", blur);
    document.addEventListener("visibilitychange", hidden);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
      window.removeEventListener("blur", blur);
      document.removeEventListener("visibilitychange", hidden);
    };
  }, [begin, rewrite, hint, closeChart, skipToMorning, started]);

  useEffect(() => () => audio.current?.dispose(), []);

  const pointAt = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const g = game.current;
    // The overlay is the view at the device's resolution, whatever size the art is drawn at.
    const element = overlayCanvas.current;
    if (!g || !element) return null;
    const rect = element.getBoundingClientRect();
    const dpr = element.width / rect.width;
    const x = (event.clientX - rect.left) * dpr;
    const y = (event.clientY - rect.top) * dpr;
    const state = ui.current;
    const frame = { camera: state.camera, scale: state.scale, inset: state.inset };
    const point = worldPoint(x, y, frame, element);
    // A thing afloat wins over one on the floor beneath it.
    let line: number | null = null;
    let best = 11;
    const crate = !state.crates?.open ? state.crates?.out?.line : undefined;
    for (const shown of [...g.shown].sort((a, b) => +a.under - +b.under)) {
      if (shown.where === "pack") continue;
      const near = shown.line === crate ? 6 : 0;
      const distance = Math.hypot(shown.x - point.x, shown.y - shown.z - 2 - point.y) - near;
      // A shut crate wins within a tile of where it's drawn, even over a boat, and a held piece goes down on its tile.
      if (near && distance < 10) return { line: crate!, tile: tileOf(shown) };
      if (distance < best && !(line !== null && shown.under)) {
        best = distance;
        line = shown.line;
      }
    }
    return { line, tile: tileAt(x, y, frame, element) };
  };

  const onMove = (event: React.PointerEvent<HTMLCanvasElement>) => {
    // A finger has no hover: a drag mustn't leave a target for Rewrite.
    if (event.pointerType !== "mouse") return;
    const g = game.current;
    const hit = pointAt(event);
    if (!g || !hit) return;
    g.hover = hit.line;
    const reads = hit.line === null && ((!g.heldThing() && onBoard(hit.tile)) || onTock(hit.tile));
    event.currentTarget.style.cursor = hit.line !== null || reads ? "pointer" : "default";
  };

  const onClick = (event: React.PointerEvent<HTMLCanvasElement>) => {
    event.currentTarget.focus();
    fold();
    if (!ui.current.barrelBurst || !started) return begin();
    // Back past the first beat, the first click may be the first gesture, as a key press may be.
    audio.current ??= createIslandAudio();
    void audio.current.unlock();
    const g = game.current;
    const hit = pointAt(event);
    if (!g || !hit) return;
    closeChart();
    if (ui.current.picking) {
      ui.current.picking = false;
      setPicking(false);
      // The sky, or a thing under a pile, is a line too: Things lists them all.
      if (hit.line !== null) openRecord(hit.line);
      else void openThings({});
      return;
    }
    actAt(g, hit);
  };

  function actAt(g: Game, hit: { tile: Tile; line: number | null }) {
    // Tock answers a click from anywhere, hands full or not.
    if (hit.line === null && onTock(hit.tile)) return meetTock();
    const held = g.heldThing();
    // The keeper's board by the hearth: walk up and read it, as E does in front of it.
    const board = SPOT_TILES.board;
    if (TOUCH && hit.line === null && !held && hit.tile.x === board.x && hit.tile.y === board.y) {
      const read = () => {
        g.faceToward(board);
        g.interact();
      };
      if (!g.walkTo({ x: board.x, y: board.y + 1 }, read) && !g.walkTo(board, read, true))
        mark(g, hit.tile, false);
      return;
    }
    // Wren's chart: walk up to the board and read it.
    if (hit.line === null && !held && onBoard(hit.tile)) {
      // Read from in front of it, whichever way you came.
      const front = { x: CHART_TILE.x, y: CHART_TILE.y + 1 };
      const read = () => {
        g.faceToward(CHART_TILE);
        g.interact();
      };
      if (!g.walkTo(front, read) && !g.walkTo(CHART_TILE, () => g.interact(), true))
        mark(g, hit.tile, false);
      return;
    }
    // Hands full, a thing is just the ground it's on, unless it's a boat to board.
    const word = hit.line === null ? undefined : g.thing(hit.line)?.word;
    if (hit.line !== null && word && kindOf(WORLD, word).rooted) return openRecord(hit.line);
    if (hit.line !== null && (!held || (word && has(kindOf(WORLD, word), "carries")))) {
      // Walk to the thing where it's drawn, so one at the end of a long shore is in reach on arrival.
      const shown = g.shown.find((each) => each.line === hit.line);
      const where = shown ? tileOf(shown) : hit.tile;
      const line = hit.line;
      // A stone in the ford or the causeway is a step: a click walks onto it, and only E lifts it. The bay's stone
      // leads nowhere, so a click stands beside it and lifts it.
      const stone = platformSpotAt(where.x, where.y);
      if (!held && stone && stone !== "bay" && g.island.platforms.has(stone)) {
        mark(g, where, g.walkTo(where));
        return;
      }
      const afloat = !!shown && isWater(shown.where);
      if (!g.walkTo(where, () => g.interact(line), afloat)) mark(g, hit.tile, false);
      return;
    }
    // While carrying, a click on water walks to the edge and throws; a click by a place puts the thing there. A
    // stone afloat in the bay leads nowhere, so a click on it throws too.
    if (held && platformSpotAt(hit.tile.x, hit.tile.y) === "bay") {
      mark(g, hit.tile, g.throwToward(hit.tile));
      return;
    }
    const walked = g.walkTo(
      hit.tile,
      held && g.placesAt(hit.tile) ? () => g.putDown(hit.tile) : null,
    );
    mark(g, hit.tile, walked || g.throwToward(hit.tile));
    const gate = at(hit.tile.x, hit.tile.y) === "G" && !(held && g.placesAt(hit.tile));
    if (!g.island.gateOpen && (gate || (!walked && insideWorkshop(hit.tile.x, hit.tile.y))))
      say(reaction("gate-shut"), true);
  }

  // Where a click sends you, or a shake and a knock where it can't.
  function mark(g: Game, tile: Tile, reached: boolean) {
    if (!reached) audio.current?.sfx("bump");
    ui.current.effects.push({
      kind: reached ? "mark" : "nope",
      x: tile.x * TILE + 8,
      y: tile.y * TILE + 8,
      start: g.now,
      end: g.now + (reached ? 420 : 380),
    });
  }

  const toggleSound = () => {
    audio.current ??= createIslandAudio();
    audio.current.muted = !audio.current.muted;
    setMuted(audio.current.muted);
  };
  function openStep(
    beat: number,
    index: number,
    open: Omit<NonNullable<Step["open"]>, "label"> = {},
  ) {
    if (open.record) return openRecord(open.record);
    const opened = open.file ? openOwn(open.file) : openThings({ history: open.history && !AWAY });
    void opened.then((ok) => {
      const state = ui.current;
      if (ok && state.beat === beat) state.opened = Math.max(state.opened, index);
    });
  }

  const beat = game.current?.island.current ?? 1;
  const crateShown = crate && (crate.out || crate.kept.length > 0) ? crate : null;
  // The chart's lines, read at its board, or once every crate is kept until they're put away.
  const chartShown =
    !!crateShown &&
    crateShown.kept.length > 0 &&
    (chartOpen ||
      (chapterEnd(crateShown.kept.length) &&
        !crateShown.out &&
        cratesShelved !== crateShown.kept.length &&
        !westAhead));
  const showStart = !started || !burst;
  const tide = workTide(crateLog?.length ?? 0, !!crate?.out, heard);
  // Not over chapter one's last beat: the hand-over says it first.
  const waits =
    !westAhead && (tide.do === "wait" || tide.do === "switch")
      ? AWAY
        ? ON_COMPUTER.crates(tide.crate)
        : workWaits(tide.crate, tide.do === "wait")
      : null;
  const manual = !AWAY && waits && crate?.next?.op === "tide" ? crate.next.crate : null;
  const takeCrate = manual && (
    <button
      type="button"
      disabled={requested === manual}
      onClick={() => {
        const state = ui.current;
        if (state.bringing || state.crates?.out || state.crateLog?.length !== manual - 1) return;
        const failed = () => {
          setRequested(null);
          say("The crate couldn't land. Try bringing it in again.", true);
        };
        if (
          askLedger({ op: "tide", crate: manual }, (ok) => {
            if (!ok) failed();
          })
        ) {
          setRequested(manual);
          closeChart();
          canvas.current?.focus();
        } else if (!state.asking) failed();
      }}
    >
      {requested === manual ? "Bringing in a crate…" : "Bring in a crate"}
    </button>
  );
  const teach = !AWAY && parcel && plainWord(parcel.word);
  // Past first light, Your list starts from the record in the lamp.
  const lamp = things ? lampRecord(things) : undefined;
  const lit = !!guide && (guide.beat > 1 || guide.island.lampLit);
  // A click on a card's button hands the keys back to the island, so Space can't press it again.
  const handBack = (event: React.MouseEvent) => event.detail > 0 && canvas.current?.focus();

  return (
    <main className="island" data-beat={beat} data-touch={TOUCH || undefined}>
      <canvas
        ref={canvas}
        className="island-canvas"
        tabIndex={0}
        aria-label={
          TOUCH
            ? "Workshop Island. Tap where to walk, and tap a thing to pick it up or put it down."
            : "Workshop Island. Arrow keys or WASD to walk, E to pick up or put down, R to rewrite, H for a hint."
        }
        onPointerMove={onMove}
        // Off the island, the pointer no longer picks what E takes.
        onPointerLeave={() => {
          if (game.current) game.current.hover = null;
        }}
        // A finger acts as it lifts, when the tap counts as the person's: sound starts, and Things can open.
        onPointerDown={(event) => event.pointerType === "mouse" && onClick(event)}
        onPointerUp={(event) => event.pointerType !== "mouse" && onClick(event)}
      />
      <canvas ref={overlayCanvas} className="island-over" aria-hidden="true" />
      {guide && burst && guide.beat < 8 && !ending && !bottle && !crateShown && (
        <GoalPanel
          key={guide.beat}
          choice={choice}
          onPreview={(word) => {
            if (word) choose(word);
            preview.current = word;
            if (word) audio.current?.sfx("tick");
          }}
          island={guide.island}
          beat={guide.beat}
          step={guide.step}
          done={guide.done}
          onOpen={(index, open) => openStep(guide.beat, index, open)}
          onGo={() => {
            const g = game.current;
            if (!g?.settledIsland || g.island !== guide.island) return;
            const next = waypoint(g.island);
            if (!next) return;
            // After a restart this button can be the first gesture that unlocks sound.
            begin();
            const item = "line" in next ? g.shown.find((s) => s.line === next.line) : null;
            if (item) actAt(g, { line: item.line, tile: tileOf(item) });
            else if ("spot" in next) actAt(g, { tile: SPOT_TILES[next.spot], line: null });
          }}
          onAsk={requestTock}
          onFocus={() => canvas.current?.focus()}
        />
      )}
      {parcel && !tockCard && (
        <div className="island-card island-parcel" role="dialog" aria-label="An unknown word">
          <p>
            Hmm, the island doesn't know "{parcel.word}" yet!{" "}
            {AWAY
              ? "Words are taught in dohc on your computer."
              : teach && askedWords.has(teach)
                ? `Tock asked your agent to teach ${teach}. Once it's ready, click Source changed · Review above.`
                : teach
                  ? "Tock, Wren's robot, can ask your agent to teach it."
                  : "Tock only handles simple words, so you can copy a request for your agent instead."}
          </p>
          {!AWAY && crate?.open && crate.out?.fair && (
            <p>A crate is open. Teaching a word edits world.json, which turns off par for it.</p>
          )}
          {beat === 1 && <p>Or try typing torch. The island already knows that one!</p>}
          <div className="island-card-actions">
            {teach ? (
              <button
                type="button"
                onClick={(event) => {
                  handBack(event);
                  requestTock(teachWordRequest(teach), {
                    force: askedWords.has(teach),
                    teach,
                  });
                }}
              >
                {askedWords.has(teach) ? "Ask Tock again" : `Ask Tock to teach ${teach}`}
              </button>
            ) : (
              !AWAY && (
                <button
                  type="button"
                  onClick={(event) => {
                    handBack(event);
                    void copy(teachWordRequest(parcel.word));
                  }}
                >
                  {copied ? "Copied!" : "Copy request for your agent"}
                </button>
              )
            )}
            <button
              type="button"
              className="quiet"
              onClick={() => {
                setParcel(null);
                canvas.current?.focus();
              }}
            >
              Close
            </button>
          </div>
        </div>
      )}
      {problems.length > 0 && !problemsDismissed && (
        <div className="island-card island-problems" role="status">
          <p>world.json has a few entries the island skipped:</p>
          <ul>
            {problems.slice(0, 4).map((problem) => (
              <li key={problem}>{problem}</li>
            ))}
          </ul>
          <div className="island-card-actions">
            <button
              type="button"
              className="quiet"
              onClick={() => {
                setProblemsDismissed(true);
                canvas.current?.focus();
              }}
            >
              Close
            </button>
          </div>
        </div>
      )}
      {unread && (
        <div className="island-card island-problems" role="alert">
          <p>Couldn't load the island's records. {unread.message}</p>
          <div className="island-card-actions">
            <button
              type="button"
              onClick={() => {
                query.reload();
                logged.reload();
                opened.reload();
              }}
            >
              Try again
            </button>
          </div>
        </div>
      )}
      {/* One live region for every line, so a screen reader hears each one as it comes. */}
      <div aria-live="polite">
        {caption && (
          // A story line waits for Next: a click on it, or Enter.
          <p
            key={caption.start}
            className={caption.wait ? "island-caption island-caption-wait" : "island-caption"}
            onClick={() => {
              if (!skipToMorning()) {
                ui.current.next = true;
                stepCaption();
              }
              canvas.current?.focus();
            }}
          >
            {caption.text}
            {caption.wait && (
              <button type="button" className="island-next">
                Next{!TOUCH && <kbd>Enter</kbd>}
              </button>
            )}
          </p>
        )}
      </div>
      {title && !bridge && (
        <div className="island-title" aria-hidden="true">
          <h1>First light!</h1>
          <p>
            {lamp ? `Your ${lamp.word}, line ${lamp.line} in Things,` : "Your record"} lit the
            lighthouse
          </p>
        </div>
      )}
      {showStart && things && !pageTurn && (
        <div className="island-welcome">
          <h1>Workshop Island</h1>
          <p>Light the lamp. Bring the stars home.</p>
          {LIGHTS.length > 0 && guide?.beat === 1 && (
            <div className="island-launch">
              <strong>
                {AWAY
                  ? "Pick a light. In Things, tap + and enter its Word."
                  : "Pick a light to make in Things"}
              </strong>
              <Lights
                onPick={(word) => {
                  begin();
                  choose(word);
                  preview.current = word;
                  canvas.current?.focus();
                  openStep(1, 0);
                }}
              />
            </div>
          )}
        </div>
      )}
      {showStart && things && (
        <div className={pageTurn ? "island-start island-page" : "island-start"}>
          {pageTurn ? (
            <p>
              Something changed on the island!{" "}
              {TOUCH ? "Tap to see what happens." : "Press any key to see what happens."}
            </p>
          ) : (
            <button
              type="button"
              onClick={() => {
                canvas.current?.focus();
                begin();
              }}
            >
              {TOUCH ? "Tap to start" : "Press any key"}
            </button>
          )}
        </div>
      )}
      {ending && !tockCard && (
        <div className="island-card island-ending" role="dialog" aria-label="Morning">
          <h2>Morning on Workshop Island</h2>
          <p>
            You brought the sun up. The island lives in your workspace, so you can come back to it.
            Try a new Word in Things or look for a message in a bottle.
          </p>
          {!AWAY ? (
            <p>
              Pages, Collections, Files, and Chats are in your workspace sidebar. Sync a workspace
              to share pages, Collections, and other apps by link.
            </p>
          ) : (
            <p>Pages, Collections, and Files are on Home, and Chats is in your tab bar.</p>
          )}
          {!AWAY &&
            heard &&
            (crateLog?.length ?? 0) < CRATES.length &&
            (heard.on ? (
              <p>
                Work summary is on. Wren's later crates arrive the morning after you finish work in
                this workspace.
              </p>
            ) : (
              <p>
                Turn on Work summary, and Wren's later crates arrive the morning after you finish
                work in this workspace. The island only sees that you finished work here, never what
                you wrote.
              </p>
            ))}
          <div className="island-card-actions">
            <button
              type="button"
              onClick={() => {
                window.clearTimeout(endingTimer.current);
                endingTimer.current = 0;
                setEnding(false);
                setHeld(false);
                ui.current.endingAt = null;
                // The morning's lines end with its card.
                ui.current.queue = ui.current.queue.filter((line) => line.beat !== 8);
                ui.current.release = 1;
                const shelf = ui.current.bottles;
                if (shelf?.read === 0 && !shelf.open) say(BOTTLE_ARRIVES);
              }}
            >
              Keep playing
            </button>
            {!AWAY && heard && !heard.on && (crateLog?.length ?? 0) < CRATES.length && (
              <button type="button" className="quiet" onClick={turnOn}>
                Turn on Work summary
              </button>
            )}
            {!AWAY && (
              <button type="button" className="quiet" onClick={() => requestTock(BUILD_REQUEST)}>
                Ask Tock to build an app
              </button>
            )}
          </div>
        </div>
      )}
      {crateShown &&
        burst &&
        !held &&
        !ending &&
        (chartShown ||
          crateShown.out ||
          !chapterEnd(crateShown.kept.length) ||
          westAhead ||
          waits) && (
          <CrateCard
            key={folds}
            crates={crateShown}
            chart={chartShown}
            changes={crateChanges}
            tag={crateShown.out ? tags.get(crateShown.out.crate) : undefined}
            waits={waits}
            takeCrate={takeCrate}
            on={heard?.on === true}
            ready={!!heard?.on && heard.arrivals.length > 0}
            onTurnOn={turnOn}
            onOpen={() => void openThings({})}
            onRecord={openRecord}
            cardRef={chartCard}
            onClose={closeChart}
            onRules={(open) => {
              rulesOpen.current = open;
            }}
            onFocus={() => canvas.current?.focus()}
          />
        )}
      {bottle &&
        burst &&
        !held &&
        !ending &&
        !crateShown &&
        !(shelved && bottle.read === MESSAGES.length) && (
          <BottleCard
            bottle={bottle}
            result={result}
            onOpen={() => void openThings({})}
            onAsk={requestTock}
            onFile={openOwn}
            onClose={() => {
              setShelved(true);
              ui.current.shelved = true;
            }}
            onRules={() => canvas.current?.focus()}
          />
        )}
      {bridge &&
        lit &&
        burst &&
        !held &&
        !ending &&
        !tockCard &&
        !parcel &&
        sailing !== "at sea" && (
          <BridgeCard
            world={WORLD}
            record={lamp}
            job={listJob}
            onJob={setListJob}
            light={lamp && anotherLight(LIGHTS, WORLD, lamp.word)}
            copied={copied}
            onOpen={openRecord}
            onCopy={(text) => void copy(text)}
            onAsk={(text) => requestTock(text, { said: LIST_SENT })}
            onClose={() => {
              setBridge(false);
              canvas.current?.focus();
            }}
          />
        )}
      {tockCard && (
        <TockCard
          shows={tockCard.shows}
          request={tockCard.ask}
          onWake={(event) => {
            handBack(event);
            void askTock(tockCard.ask, tockCard.options);
          }}
          onClose={() => {
            canvas.current?.focus();
            say(TOCK_NOT_NOW, true);
            setTockCard(null);
          }}
        />
      )}
      {!showStart && things && !held && !ending && !tockCard && !parcel && !unread && (
        <div className="island-tools">
          {guide && guide.beat > 1 && things.some((t) => isSpot(t.where)) && (
            <button
              type="button"
              className="island-sail"
              title="Sail for fallen stars"
              onClick={() => {
                begin();
                game.current?.releaseAll();
                setSailing("at sea");
              }}
            >
              <WordSprite art="boat" /> Starwake
            </button>
          )}
          {lit && (
            <button
              type="button"
              className={shine ? "island-list island-shine" : "island-list"}
              title="Make a list of your own"
              aria-expanded={bridge}
              onClick={() => {
                game.current?.releaseAll();
                setTitle(false);
                setShine(false);
                setBridge(true);
              }}
            >
              <WordSprite art={lamp ? kindOf(WORLD, lamp.word).art : "lantern"} /> Your list
            </button>
          )}
          <button
            className="island-book"
            title="Field guide"
            type="button"
            onClick={() => {
              game.current?.releaseAll();
              setBook(true);
            }}
          >
            <WordSprite art="map" /> Field guide
          </button>
        </div>
      )}
      {sailing && things && (
        <Starwake
          keys={KEYS}
          open={sailing === "at sea"}
          onWin={(stars) => {
            ui.current.stars = stars;
          }}
          world={WORLD}
          things={things}
          bottles={bottle?.read ?? 0}
          crates={crate?.kept.length ?? 0}
          scoring={!!bottle?.open || !!crate?.open}
          audio={audio.current}
          onOpenRecord={openRecord}
          onClose={() => {
            setSailing("ashore");
            canvas.current?.focus();
          }}
        />
      )}
      {book && things && (
        <FieldGuide
          world={WORLD}
          things={things}
          bottles={bottle?.read ?? 0}
          crates={crate?.kept.length ?? 0}
          scoring={!!bottle?.open || !!crate?.open}
          onOpen={(target) => {
            setBook(false);
            if (typeof target === "number") openRecord(target);
            else if (target === "world") void openOwn("world.json");
            else void openThings({ history: target === "history" });
          }}
          onClose={() => {
            setBook(false);
            canvas.current?.focus();
          }}
        />
      )}
      {TOUCH ? (
        // A finger's R, H and M, out of the caption's way.
        <nav className="island-touch" aria-label="Island">
          {!showStart && (
            <>
              {action && !picking && (
                <button
                  type="button"
                  onClick={() => {
                    closeChart();
                    game.current?.interact();
                  }}
                >
                  {action}
                </button>
              )}
              <button type="button" aria-pressed={picking} onClick={rewrite}>
                {picking ? "Cancel" : "Rewrite"}
              </button>
              <button type="button" onClick={hint}>
                Hint
              </button>
            </>
          )}
          <button
            type="button"
            aria-pressed={muted}
            onClick={(event) => {
              handBack(event);
              toggleSound();
            }}
          >
            {muted ? "Sound off" : "Sound on"}
          </button>
        </nav>
      ) : (
        <>
          {!showStart && (
            // The keys a player can't see on the island, in the corner across from Sound.
            <p className="island-keys" aria-hidden="true">
              <kbd>H</kbd> hint <kbd>Q</kbd> lines <kbd>R</kbd> rewrite <kbd>M</kbd> sound
            </p>
          )}
          <button
            type="button"
            className="island-mute"
            aria-pressed={muted}
            onClick={(event) => {
              handBack(event);
              toggleSound();
            }}
          >
            {muted ? "Sound off" : "Sound on"}
          </button>
        </>
      )}
    </main>
  );
}

// How far down the canvas the cards along its top reach, in world pixels at `css` device pixels per CSS pixel.
function topCover(canvas: HTMLCanvasElement, css: number): number {
  const view = canvas.getBoundingClientRect();
  const middle = view.left + view.width / 2;
  let cover = 0;
  for (const card of canvas.parentElement?.querySelectorAll(".island-card, .island-goal") ?? []) {
    const rect = card.getBoundingClientRect();
    if (rect.height && rect.top - view.top < 48 && rect.left < middle && rect.right > middle)
      cover = Math.max(cover, rect.bottom - view.top);
  }
  return Math.ceil(Math.min(cover, view.height / 2) / css);
}

// What E would do now, for a finger's button: nothing in reach and nothing held leaves no button.
function actionOf(g: Game): string | null {
  if (g.heldThing()) return g.boatInReach() ? "Board" : "Put down";
  // In E's order: Wren's chart, Tock, a thing in reach, then the keeper's board.
  const facing = (tile: Tile) => {
    const face = g.facingTile();
    return face.x === tile.x && face.y === tile.y;
  };
  if (facing(CHART_TILE)) return "Read";
  if (facing(TOCK_TILE)) return "Meet Tock";
  const line = g.reachableLine();
  const thing = line === null ? undefined : g.thing(line);
  if (thing)
    return kindOf(WORLD, thing.word).rooted ? null : g.boatInReach(line) ? "Board" : "Pick up";
  return facing(SPOT_TILES.board) ? "Read" : null;
}

// The piece a crate's goal is about, and the area it asks for.
function goalOf(done: Opened): { index: number; area: Area } {
  const goal = CRATES[done.crate - 1]!.goal;
  const [index, , area] = goal.find(([, , each]) => AREAS[each]) ?? goal[0]!;
  return { index, area };
}

// What the keeper says of a kept crate, naming where its piece ended up, or the area it was asked into.
function solvedLines(done: Opened, where?: string): readonly string[] {
  const solved = [
    CRATE_LINES[done.crate - 1]!.solved(placeName(where ?? goalOf(done).area)),
  ].flat();
  return chapterEnd(done.crate) ? [...solved, CHAPTER_DONE[done.crate / CHAPTER - 1]!] : solved;
}

// The tiles Wren's board covers, where a click reads the chart.
function onBoard(tile: { x: number; y: number }): boolean {
  return (
    Math.abs(tile.x - CHART_TILE.x) <= 2 && tile.y <= CHART_TILE.y && tile.y >= CHART_TILE.y - 3
  );
}

// Tock's tile and the one its head reaches into, where a click meets it.
function onTock(tile: { x: number; y: number }): boolean {
  return tile.x === TOCK_TILE.x && (tile.y === TOCK_TILE.y || tile.y === TOCK_TILE.y - 1);
}

// A kept crate's beat: its piece lands on the chart, then the next crate may wash up.
const KEEP_LANDS = 900;
const KEEP_BEAT = 4200;
// After a chapter's last beat, how long the view rests on the light west of the rock: for Wren's reply, two whole
// cycles of it, before the list of every crate kept opens over that corner. The last rests until Wren is ashore.
const westLook = (kept: number) =>
  kept === CHAPTER ? 3500 : kept === CRATES.length ? 14_000 : 3 * REPLY_CYCLE + 400;
// What the light west of the rock shows with this many crates kept, once the last one's beat has played or not.
const westStage = (kept: number, done: boolean) =>
  Math.min(Math.floor(kept / CHAPTER) - +(chapterEnd(kept) && !done), 4) as Frame["westLight"];
// Wren's reply frames the light and Gull Rock together, so both, and the boat, are on screen at any width.
// The last one looks at the beacon instead, where the boat comes in.
const westView = (kept: number) =>
  kept >= CRATES.length
    ? MOORING
    : {
        x: kept > CHAPTER ? (WEST_LIGHT.x + SPOT_TILES.ledge.x * TILE + 8) / 2 : WEST_LIGHT.x,
        y: WEST_LIGHT.y + (kept > 2 * CHAPTER ? 8 : 0),
      };
// After a look finds nothing, the island looks once more, in case the desktop was still counting; in view, it looks
// every few minutes. After Turn on Work summary, it looks a few times while the owner flips the switch.
const LOOK_AGAIN = 4000;
const LOOK_EVERY = 3 * 60_000;
const LOOK_AFTER_SWITCH = [4000, 15_000, 40_000];

// How far below the middle of the view the chart's board sits, in world pixels. A card that covers the middle of a
// narrow view puts the board between the card and the caption, which takes two lines there.
function boardDrop(card: DOMRect, view: DOMRect, css: number): number {
  if (card.right - view.left < view.width / 2 - 40 * css) return 0;
  return ((card.bottom - view.top + view.height - 120) / 2 - view.height / 2) / css;
}

const changeCount = (count: number) => `${count} ${count === 1 ? "change" : "changes"}`;
const verdict = (took: number, par: number) =>
  took < par ? "Under par!" : took === par ? "Right on par!" : "Over par.";

const LIGHTS = lightChoices(WORLD);
const JOURNEY = [
  "Make a record",
  "Edit a word",
  "Chain reactions",
  "Undo an edit",
  "Change a rule",
  "Aim the beacon",
  "Raise the sun",
];

function Lights({ choice, onPick }: { choice?: string; onPick: (word: string) => void }) {
  return (
    <div className="island-lights" role="group" aria-label="Choose a light">
      {LIGHTS.map((word) => (
        <button
          type="button"
          key={word}
          aria-pressed={choice === undefined ? undefined : word === choice}
          onClick={() => onPick(word)}
        >
          <WordSprite art={kindOf(WORLD, word).art} />
          {word}
        </button>
      ))}
    </div>
  );
}

function GoalPanel(props: {
  island: Island;
  beat: number;
  step: number;
  done: number;
  onOpen: (index: number, open: NonNullable<Step["open"]>) => void;
  onGo: () => void;
  choice: string | undefined;
  onPreview: (word?: string) => void;
  onAsk: (text: string) => void;
  onFocus: () => void;
}) {
  const { island, beat, step: current } = props;
  const { goal, steps, about, ask } = BEATS[beat]!;
  const [hidden, setHidden] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [answer, setAnswer] = useState<string | null>(null);
  const { choice } = props;
  if (hidden)
    return (
      <button type="button" className="island-goal-show" onClick={() => setHidden(false)}>
        What to do: {goal}
      </button>
    );
  const target = waypoint(island);
  const pickup = target && "line" in target ? island.line(target.line) : undefined;
  const cargo = pickup ?? island.held;
  const go =
    target && "spot" in target
      ? target.spot === "lamp"
        ? "Light the lamp"
        : "Drop in stream"
      : pickup && !kindOf(WORLD, pickup.word).rooted
        ? `Pick up ${pickup.word}`
        : null;
  const fullHands = island.held && !target && current === 2 && (beat === 1 || beat === 2);
  const opening = beat === 1 && current < 2;
  return (
    <section
      className="island-goal"
      aria-label="What to do"
      data-expanded={expanded || undefined}
      onClick={(event) => event.detail > 0 && props.onFocus()}
    >
      <div className="island-goal-head">
        <span className="island-goal-count">
          {beat} / {JOURNEY.length} · {JOURNEY[beat - 1]}
        </span>
        <button
          type="button"
          className="island-steps quiet"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? "Show less" : "All steps"}
        </button>
        <button
          type="button"
          className="quiet"
          onClick={() => {
            setHidden(true);
            props.onPreview();
          }}
        >
          Hide
        </button>
      </div>
      <div className="island-route" aria-hidden="true">
        {JOURNEY.map((name, i) => (
          <i key={name} className={i + 1 < beat ? "past" : i + 1 === beat ? "here" : ""} />
        ))}
      </div>
      <h2>{goal}</h2>
      {opening && current === 0 && LIGHTS.length > 0 && (
        <Lights choice={choice} onPick={props.onPreview} />
      )}
      <ol aria-live="polite">
        {steps.map((step, index) => {
          const now = index === current;
          const done = index < current || (props.done >> index) & 1;
          // An edit in another pane has no completion signal until it changes the island.
          const reopen =
            !step.open && now && !go && !fullHands
              ? steps.slice(0, index).findLastIndex((earlier) => earlier.open !== undefined)
              : -1;
          const open = reopen === -1 ? step.open : steps[reopen]?.open;
          const canOpen = open && !(AWAY && open.file);
          let text = phoneWords(step.text);
          if (beat === 1 && index === 1) text = text.replace("torch", () => choice ?? "a light");
          if (now && opening && current === 0 && !AWAY && choice)
            text = `Write “${choice}” in Things. Watch the beach.`;
          if (now && fullHands)
            text = phoneWords("Click the barrel to put down what you're carrying first.");
          if (now && beat === 2 && index === 2 && go && island.held)
            text = phoneWords("Click the stream. A heavy object makes a stepping stone.");
          return (
            <li
              key={step.text}
              value={index + 1}
              className={now ? "now" : done ? "done" : undefined}
            >
              {text}
              {now && (canOpen || step.answer || go) && (
                <span className="island-card-actions">
                  {go && cargo && (
                    <button
                      type="button"
                      onClick={() => {
                        props.onFocus();
                        props.onGo();
                      }}
                    >
                      <WordSprite art={kindOf(WORLD, cargo.word).art} /> {go}
                    </button>
                  )}
                  {canOpen && (
                    <button
                      type="button"
                      className={reopen >= 0 ? "quiet" : undefined}
                      onClick={() => {
                        props.onFocus();
                        props.onOpen(reopen >= 0 ? reopen : index, open);
                      }}
                    >
                      {AWAY && open.history ? "Open Things" : open.label}
                    </button>
                  )}
                  {step.answer && answer !== step.answer && (
                    <button type="button" className="quiet" onClick={() => setAnswer(step.answer!)}>
                      Show answer
                    </button>
                  )}
                </span>
              )}
              {now && answer === step.answer && <b>Answer: {step.answer}</b>}
            </li>
          );
        })}
      </ol>
      {ask && !AWAY && (
        <div className="island-card-actions island-goal-ask">
          <button type="button" className="quiet" onClick={() => props.onAsk(ask)}>
            Ask Tock to do it
          </button>
        </div>
      )}
      {expanded && about && <p className="island-goal-about">{about}</p>}
    </section>
  );
}

// Tock's card says what waking it does before dohc opens anything: what an agent is, where its jobs show, and that
// with no agent on, dohc opens Settings.
const TOCK_SAYS = {
  meet: "Wake Tock up to see if an agent is ready. If you need one, dohc opens Settings. You can review each request before you send it.",
  setup: "No agent is turned on yet. Add or enable one in Settings, then come back here.",
} as const;

function TockCard(props: {
  shows: keyof typeof TOCK_SAYS;
  request?: string;
  onWake: (event: React.MouseEvent) => void;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  return (
    <dialog
      ref={dialog}
      className="island-card island-tock"
      aria-label="Tock"
      onClose={props.onClose}
    >
      <h2>Tock, Wren's robot</h2>
      <p>
        Tock can send a job to the first AI agent ready in dohc. That agent can edit files for you.
      </p>
      {props.request ? (
        <blockquote className="island-bridge-request">{props.request}</blockquote>
      ) : null}
      <p>
        {props.request && props.shows === "meet"
          ? "This goes to your agent’s chat. If you haven’t set one up, dohc opens Settings first."
          : TOCK_SAYS[props.shows]}
      </p>
      <div className="island-card-actions">
        <button type="button" onClick={props.onWake}>
          {props.request ? "Send request" : "Wake Tock"}
        </button>
        <button type="button" className="quiet" onClick={() => dialog.current?.close()}>
          Not now
        </button>
      </div>
    </dialog>
  );
}

function BottleCard(props: {
  bottle: Bottles;
  result: string | null;
  onOpen: () => void;
  onAsk: (text: string) => void;
  onFile: (file: string) => void;
  onClose: () => void;
  onRules: () => void;
}) {
  const { read, open, message, changes, took } = props.bottle;
  const [answer, setAnswer] = useState(false);
  const tock = BOTTLES[read]?.tock;
  // A click hands the keys back to the island, as the rules' summary does.
  const press = (event: React.MouseEvent, then: () => void) => {
    if (event.detail > 0) props.onRules();
    then();
  };
  if (open && message)
    return (
      <div className="island-card island-bottle" role="status">
        <h2>
          Bottle {read + 1} of {MESSAGES.length}
        </h2>
        <p className="island-bottle-message">{message.text}</p>
        {message.rock && (
          <p>
            Gull Rock is the tall rock in the bay, west of the lighthouse. You can't walk out to it.
          </p>
        )}
        <p className="island-bottle-count">{BOTTLES[read]!.law}</p>
        {tock && answer && (
          <p>
            <b>Answer:</b> {phoneWords(tock.answer)}
          </p>
        )}
        {/* A phone has no agent and no files: the answer is all there is. */}
        {tock && !(AWAY && answer) && (
          <div className="island-card-actions">
            {answer ? (
              <>
                <button
                  type="button"
                  onClick={(event) => press(event, () => props.onAsk(tock.ask))}
                >
                  Ask Tock to do it
                </button>
                <button
                  type="button"
                  className="quiet"
                  onClick={(event) => press(event, () => props.onFile("world.json"))}
                >
                  Open world.json
                </button>
              </>
            ) : (
              <button
                type="button"
                className="quiet"
                onClick={(event) => press(event, () => setAnswer(true))}
              >
                Show answer
              </button>
            )}
          </div>
        )}
        {/* Closed, so the card stays short enough to leave the beacon in view in a narrow pane. A click hands the
            keys back to the island; Enter or Space on the focused summary opens and closes it as usual. */}
        <details className="island-bottle-count">
          <summary onClick={(event) => event.detail > 0 && props.onRules()}>
            {changeCount(changes)} so far · Par {message.par}. <u>What counts?</u>
          </summary>
          Adding a record, editing a Word, or using Undo counts as 1 change. Walking, carrying,
          throwing, and editing world.json are free.
        </details>
      </div>
    );
  if (read >= MESSAGES.length)
    return (
      <div className="island-card island-bottle" role="status">
        <h2>All bottles read!</h2>
        <p>
          Turns out the gull wrote them all, and now it's out of paper. Want to keep experimenting?
          Add any word you want in Things and see what happens!
        </p>
        <ol>
          {MESSAGES.map((each, index) => (
            <li key={each.text}>
              {each.text}{" "}
              <span className="island-bottle-count">
                {changeCount(took[index] ?? 0)} (Par {each.par}) ·{" "}
                {verdict(took[index] ?? 0, each.par)}
              </span>
            </li>
          ))}
        </ol>
        <div className="island-card-actions">
          <button type="button" className="quiet" onClick={props.onClose}>
            Close
          </button>
        </div>
      </div>
    );
  return (
    <div className="island-card island-bottle" role="status">
      {props.result && <p className="island-bottle-count">{props.result}</p>}
      <p>A bottle's bobbing offshore! Add bottle in Things to wash it ashore.</p>
      <div className="island-card-actions">
        <button type="button" onClick={props.onOpen}>
          Open Things
        </button>
      </div>
    </div>
  );
}

// The lid says the goal; the count reads like a bottle's. Shut, it says what keeps it shut. Kept, it gives the mark
// until the next crate washes up. The chart lists what each kept crate's piece shows.
function CrateCard(props: {
  crates: Crates;
  chart: boolean;
  changes: number;
  // What brought the crate that's in, this session.
  tag: WorkArrival | undefined;
  // Why the next crate hasn't come, and whether Work summary is on.
  waits: readonly string[] | null;
  takeCrate: React.ReactNode;
  on: boolean;
  ready: boolean;
  onTurnOn: () => void;
  onOpen: () => void;
  onRecord: (line: number) => void;
  cardRef: (element: HTMLElement | null) => void;
  onClose: () => void;
  onRules: (open: boolean) => void;
  onFocus: () => void;
}) {
  const { out, crate, open, kept, blocked } = props.crates;
  const last = kept.at(-1);
  // Chapter one's hand-over, until crate 7 is in.
  const handOver = kept.length === CHAPTER && !out;
  const [picked, setSheet] = useState<number | null>(null);
  // On a touch screen the open crate's card folds to one line, so more of the island shows.
  const [folded, setFolded] = useState<number | null>(null);
  const sheets = Math.ceil(kept.length / CHAPTER);
  const sheet = picked ?? Math.max(sheets - 1, 0) * CHAPTER;
  const back = (sheet || sheets * CHAPTER) - CHAPTER;
  const turnOn = (
    <button type="button" onClick={props.onTurnOn}>
      Turn on Work summary
    </button>
  );
  const what = (
    <p className="island-bottle-count">
      The island only sees that you finished work here, never what you wrote.
    </p>
  );
  const tag = props.tag && <p>{broughtBy(props.tag)}</p>;
  const mark = (row: Opened) => {
    const par = CRATES[row.crate - 1]!.par;
    return `${changeCount(row.lines ?? 0)} (Par ${par}) · ${row.fair ? verdict(row.lines ?? 0, par) : "No par (unscored)."}`;
  };
  if (props.chart)
    return (
      <div
        ref={props.cardRef}
        className="island-card island-bottle island-chart"
        role="dialog"
        aria-label="Wren's chart"
      >
        <h2>
          {kept.length === CRATES.length
            ? "All crates cleared!"
            : chapterEnd(kept.length)
              ? `Chapter ${kept.length / CHAPTER} complete!`
              : "Wren's chart"}
        </h2>
        {/* One sheet at a time, so Close stays in view: the newest once its chapter has begun. */}
        {sheets > 1 && <h3>Sheet {sheet / CHAPTER + 1}</h3>}
        <ol start={sheet + 1}>
          {kept
            .filter((row) => row.crate > sheet && row.crate <= sheet + CHAPTER)
            .map((row) => (
              <li key={row.crate}>
                {CRATE_LINES[row.crate - 1]!.chart}{" "}
                <span className="island-bottle-count">{mark(row)}</span>
              </li>
            ))}
        </ol>
        {/* Chapter one hands over to work, while there's still an evening for it. */}
        {handOver && (
          <p>
            {AWAY
              ? ON_COMPUTER.crates(CHAPTER + 1).join(" ")
              : props.ready
                ? WORK_READY.join(" ")
                : props.on
                  ? WORK_HANDOVER.join(" ")
                  : `${WORK_HANDOVER[0]} Crates arrive the morning after you finish work in this workspace.`}
          </p>
        )}
        {handOver && !props.on && !AWAY && what}
        <div className="island-card-actions">
          {props.takeCrate}
          {handOver && !props.on && !AWAY && turnOn}
          {sheets > 1 && (
            <button type="button" className="quiet" onClick={() => setSheet(back)}>
              See sheet {back / CHAPTER + 1}
            </button>
          )}
          <button type="button" className="quiet" onClick={props.onClose}>
            Close
          </button>
        </div>
      </div>
    );
  if (out && crate && open && TOUCH && folded === out.crate)
    return (
      <button type="button" className="island-goal-show" onClick={() => setFolded(null)}>
        Crate {out.crate}: {changeCount(props.changes)} · Par {crate.par}
      </button>
    );
  if (out && crate && open)
    return (
      <div className="island-card island-bottle" role="status">
        <div className="island-goal-head">
          <h2>
            Crate {out.crate} of {CRATES.length}
          </h2>
          {TOUCH && (
            <button
              type="button"
              className="quiet"
              onClick={() => {
                // What counts? goes with the card, so a tap on the island doesn't open it again.
                props.onRules(false);
                setFolded(out.crate);
              }}
            >
              Hide
            </button>
          )}
        </div>
        <p className="island-bottle-message">{crate.text}</p>
        <p className="island-bottle-count">
          {out.pieces
            .map((line, index) => `${CRATES[out.crate - 1]!.pieces[index]![0]} (line ${line})`)
            .join(", ")}
          . Edit Words in Things and let the island's rules do the heavy lifting. Try to hit par.
        </p>
        {blocked ? (
          <p>{blocked}</p>
        ) : (
          <div className="island-card-actions">
            {/* A finger opens a piece's record from here, wherever the piece has gone. */}
            {TOUCH &&
              out.pieces.map((line, index) => (
                <button key={line} type="button" onClick={() => props.onRecord(line)}>
                  {CRATES[out.crate - 1]!.pieces[index]![0]} · {line}
                </button>
              ))}
            <button type="button" className={TOUCH ? "quiet" : undefined} onClick={props.onOpen}>
              {TOUCH ? "Things" : "Open Things"}
            </button>
          </div>
        )}
        {tag}
        {/* As on the bottle's card, a click hands the keys back to the island; Enter or Space keeps them here. */}
        <details
          className="island-bottle-count"
          onToggle={(event) => props.onRules(event.currentTarget.open)}
        >
          <summary onClick={(event) => event.detail > 0 && props.onFocus()}>
            {changeCount(props.changes)} so far · Par {crate.par}. <u>What counts?</u>
          </summary>
          Adding a record, editing a Word, or using Undo counts as 1 change. Walking, carrying,
          throwing, and island reactions are free. Moving items directly in Things or editing
          world.json is allowed; it just turns off par for this crate.
        </details>
        {!out.fair && <p className="island-bottle-count">Par is off for this crate.</p>}
      </div>
    );
  if (out)
    return (
      <div className="island-card island-bottle" role="status">
        <p>
          {blocked ??
            (props.crates.carried
              ? CRATE_LAND
              : "A crate washed up! Pick it up, and glowing rings show where it opens.")}
        </p>
        {tag}
      </div>
    );
  if (!last) return null;
  return (
    <div className="island-card island-bottle" role="status">
      <h2>Crate {last.crate} cleared!</h2>
      <p className="island-bottle-count">{mark(last)}</p>
      <p>{CRATE_LINES[last.crate - 1]!.chart}</p>
      {props.waits && <p>{props.waits.join(" ")}</p>}
      {props.waits && !props.on && !AWAY && what}
      {props.waits && !AWAY && (
        <div className="island-card-actions">
          {props.takeCrate}
          {!props.on && turnOn}
        </div>
      )}
    </div>
  );
}

const mount =
  document.getElementById("root") ?? document.body.appendChild(document.createElement("div"));
createRoot(mount).render(
  <AppProvider>
    <App />
  </AppProvider>,
);
