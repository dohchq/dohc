import { useEffect, useRef, useState } from "react";
import { WordSprite } from "./FieldGuide.tsx";
import { listRequest } from "./game/bridge.ts";
import { AWAY, phoneWords } from "./game/phone.ts";
import type { Thing } from "./game/types.ts";
import { kindOf, type World } from "./game/world.ts";

// Your list: the light in the lamp is a record in Things, and a list of your own is the same kind of thing. It opens
// from its button and stays until it's closed. It reads the live records, so a change in Things shows here too.
export function BridgeCard(props: {
  world: World;
  record: Thing | undefined;
  // Another light to suggest for the lamp's record.
  light: string | undefined;
  job: string;
  onJob: (job: string) => void;
  copied: boolean;
  onOpen: (line: number) => Promise<boolean>;
  onCopy: (text: string) => void;
  onAsk: (text: string) => void;
  onClose: () => void;
}) {
  const { record } = props;
  const dialog = useRef<HTMLDialogElement>(null);
  const [retry, setRetry] = useState<number | null>(null);
  const [asking, setAsking] = useState(!!props.job);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  // The Word as the card opened, so a change made in Things shows here as it lands on the island.
  const [first] = useState(record?.word);
  const request = listRequest(props.job);
  const changed = record && first !== undefined && record.word !== first;
  return (
    <dialog
      ref={dialog}
      className="island-card island-bridge"
      aria-labelledby="island-bridge-title"
      onClose={props.onClose}
    >
      <header>
        <strong>Your list</strong>
        <button type="button" className="quiet" onClick={() => dialog.current?.close()}>
          Close
        </button>
      </header>
      <h2 id="island-bridge-title">
        {record && <WordSprite art={kindOf(props.world, record.word).art} />}
        {record
          ? `Your ${record.word} is line ${record.line} in Things`
          : "The island runs on a list called Things"}
      </h2>
      {record && (
        <>
          <p aria-live="polite">
            {changed
              ? `It's ${record.word} in Things and in the lamp now. One record, two places.`
              : props.light
                ? AWAY
                  ? `Open the record. Change its Word to ${props.light}, then come back to see the lamp.`
                  : phoneWords(
                      `Open the record. Click its title, type ${props.light} and press Enter. Watch the picture here change.`,
                    )
                : "Change its Word in Things and watch the lamp."}
          </p>
          <div className="island-card-actions">
            <button
              type="button"
              onClick={async () => setRetry((await props.onOpen(record.line)) ? null : record.line)}
            >
              Open line {record.line}
            </button>
          </div>
          {retry === record.line && (
            <p role="status">
              Things couldn't open this line. Try <strong>Open line {record.line}</strong> again in{" "}
              {AWAY ? "a moment" : "five seconds"}.
            </p>
          )}
        </>
      )}
      <h3>Make a list of your own</h3>
      <p>
        In dohc, a list like Things is called a Collection. Try a signup form for your club. Each
        answer adds a name to your list.
      </p>
      <p>
        {AWAY ? "In dohc on your computer, open a canvas." : null} Select <strong>+</strong> at the
        bottom of the canvas, then <strong>Table</strong> and <strong>New table</strong>. Name the
        table and press Enter. Open its menu and choose <strong>Create form</strong>.
      </p>
      {!AWAY && (
        <details
          className="island-bridge-ask"
          open={asking}
          onToggle={(event) => setAsking(event.currentTarget.open)}
        >
          <summary>Or ask your agent</summary>
          <label>
            What do you keep track of?
            <input
              type="text"
              value={props.job}
              maxLength={80}
              placeholder="Bake sale sign-ups"
              onChange={(event) => props.onJob(event.target.value)}
            />
          </label>
          <p className="island-bridge-request">{request}</p>
          <div className="island-card-actions">
            <button type="button" onClick={() => props.onCopy(request)}>
              {props.copied ? "Copied!" : "Copy request"}
            </button>
            <button type="button" className="quiet" onClick={() => props.onAsk(request)}>
              Ask Tock
            </button>
          </div>
        </details>
      )}
    </dialog>
  );
}
