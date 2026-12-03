import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { EMOJI_DATA } from "./editor/emojiData";
import { modalFocusableElements, switchModalRegion, trapModalTabKey } from "./modalFocus";
import { announceOverlayOpen } from "./overlayStack";
import { useFocusReturn } from "./ui/focusReturn";
import { isComposingKey } from "./ui/keys";

const HAS_EMOJI = /(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20E3)/u;

function isEmojiText(value: string): boolean {
  return HAS_EMOJI.test(value);
}

function searchIconChoices(query: string): readonly string[] {
  const q = query.trim().toLowerCase();
  if (!q) return EMOJI_CHOICES;
  const seen = new Set<string>();
  const matches: Array<{ emoji: string; score: number; shortcode: string }> = [];
  for (const entry of EMOJI_DATA) {
    const shortcode = entry.shortcode.toLowerCase();
    let score = -1;
    if (shortcode === q) score = 0;
    else if (shortcode.startsWith(q)) score = 1;
    else if (shortcode.includes(q)) score = 2;
    else if (entry.keywords.some((k) => k.toLowerCase().startsWith(q))) score = 3;
    else if (entry.keywords.some((k) => k.toLowerCase().includes(q))) score = 4;
    if (score >= 0) matches.push({ emoji: entry.emoji, score, shortcode });
  }
  matches.sort((a, b) => a.score - b.score || a.shortcode.localeCompare(b.shortcode));
  const result: string[] = [];
  for (const match of matches) {
    if (seen.has(match.emoji)) continue;
    seen.add(match.emoji);
    result.push(match.emoji);
    if (result.length >= 60) break;
  }
  return result;
}

// A small curated palette — enough for the common cases (docs, projects,
// status, life) without shipping a multi-thousand-emoji database. Anything
// outside the grid can be pasted into the free-text field below it.
const ICON_MAX_LENGTH = 64;

const EMOJI_CHOICES = [
  "📄",
  "📝",
  "📓",
  "📔",
  "📚",
  "📖",
  "🗒️",
  "🗂️",
  "📁",
  "📌",
  "✅",
  "☑️",
  "🔖",
  "🏷️",
  "📋",
  "🧾",
  "📊",
  "📈",
  "📉",
  "🗓️",
  "💡",
  "🔥",
  "⭐",
  "🌟",
  "✨",
  "🎯",
  "🚀",
  "🧠",
  "❤️",
  "⚡",
  "🎨",
  "🎬",
  "🎵",
  "📷",
  "🕹️",
  "🧩",
  "🛠️",
  "⚙️",
  "🔧",
  "🔨",
  "💰",
  "💳",
  "🏦",
  "📦",
  "🛒",
  "🧮",
  "📐",
  "📎",
  "✏️",
  "🖊️",
  "🌱",
  "🌿",
  "🍀",
  "🌍",
  "☀️",
  "🌙",
  "⛅",
  "❄️",
  "🔒",
  "🔑",
  "🏠",
  "🏢",
  "🏝️",
  "🧳",
  "✈️",
  "🚗",
  "🍽️",
  "☕",
  "🏃",
  "💪",
  "🐛",
  "🎓",
  "👤",
  "👥",
  "💬",
  "📣",
  "🔔",
  "❓",
  "❗",
  "⏰",
] as const;

// The emoji picker a page's icon and Explorer's Set icon… open. It closes on
// Escape or a press outside it, and gives focus back to `returnFocus`, or to
// whatever had focus before it opened.
export function IconPicker(props: {
  icon: string | undefined;
  onChoose: (icon: string) => void;
  onRemove: () => void;
  onClose: () => void;
  returnFocus?: () => HTMLElement | null | undefined;
  className?: string;
  style?: CSSProperties;
}) {
  const { onClose } = props;
  const pickerRef = useRef<HTMLDivElement | null>(null);
  const [emojiInput, setEmojiInput] = useState("");
  useFocusReturn(true, pickerRef, props.returnFocus);

  // role="dialog" implies focus moves inside on open and is constrained
  // (trapped) to the picker while it's open, then returns on close —
  // otherwise a screen reader announces a dialog the user isn't actually
  // inside, and a keyboard user who selects an emoji loses their place.
  useEffect(() => {
    // Notices closes, as it does for any dialog.
    announceOverlayOpen();
    const container = pickerRef.current;
    if (container) modalFocusableElements(container)[0]?.focus();

    // Inside a shadow root, the document sees the host as the target.
    function onPointerDown(event: MouseEvent) {
      if (pickerRef.current && !event.composedPath().includes(pickerRef.current)) onClose();
    }
    function onKeyDown(event: KeyboardEvent) {
      // F6 reaches a toast above the picker and comes back; Escape in a
      // toast comes back too instead of closing the picker.
      if (switchModalRegion(event, pickerRef.current)) return;
      if (event.key === "Escape") {
        onClose();
        return;
      }
      trapModalTabKey(event, pickerRef.current);
    }
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [onClose]);

  const iconChoices = useMemo(() => searchIconChoices(emojiInput), [emojiInput]);
  // Explorer reads an icon only up to this length, so a longer one would be
  // saved and never shown.
  const choose = (next: string) => {
    const trimmed = next.trim();
    if (trimmed && trimmed.length <= ICON_MAX_LENGTH) props.onChoose(trimmed);
  };

  return (
    <div
      ref={pickerRef}
      data-testid="page-icon-picker"
      className={`dohc-page-identity__picker dohc-pop-in ${props.className ?? ""}`}
      style={props.style}
      role="dialog"
      aria-modal="true"
      aria-label="Choose an icon"
    >
      <div className="dohc-page-identity__picker-grid">
        {iconChoices.length > 0 ? (
          iconChoices.map((choice) => (
            <button
              key={choice}
              type="button"
              aria-label={`Use ${choice}`}
              onClick={() => choose(choice)}
              className="dohc-page-identity__picker-emoji"
            >
              <span aria-hidden>{choice}</span>
            </button>
          ))
        ) : (
          <div className="col-span-full px-2 py-2 text-center text-[12px] text-muted">
            No matching emoji
          </div>
        )}
      </div>
      <div className="dohc-page-identity__picker-actions">
        <input
          data-testid="page-icon-input"
          aria-label="Search or paste an emoji"
          placeholder="Search or paste emoji"
          value={emojiInput}
          spellCheck={false}
          onChange={(event) => setEmojiInput(event.target.value)}
          onKeyDown={(event) => {
            const trimmed = emojiInput.trim();
            if (event.key === "Enter" && !isComposingKey(event) && trimmed) {
              event.preventDefault();
              if (isEmojiText(trimmed)) choose(trimmed);
              else if (iconChoices[0]) choose(iconChoices[0]);
            }
          }}
          className="dohc-page-identity__picker-field"
        />
        {props.icon ? (
          <button
            type="button"
            data-testid="page-icon-remove"
            onClick={props.onRemove}
            className="dohc-page-identity__picker-remove"
          >
            Remove
          </button>
        ) : null}
      </div>
    </div>
  );
}
