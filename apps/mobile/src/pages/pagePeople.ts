import { PHONE_READS } from "@dohc/workspace-contracts/phone-reads";
import { useEffect, useState } from "react";
import type { SignIn } from "../server/account";
import { okAnswer, segment } from "../server/api";
import { ServerError, type ServerClient } from "../server/client";
import { afterLaunch } from "../startup";

// Who else has the open page open, as the server names them from its own connections. It is read while the page is live
// and in front, and never kept: a read that fails, or a page that is covered, shows nobody.

export interface PagePeople {
  /** Null for someone with no name to show. */
  readonly names: readonly (string | null)[];
  /** How many more there are than `names`. */
  readonly more: number;
}

export const PAGE_PEOPLE_EVERY_MS = 10_000;

function readPagePeople(
  client: ServerClient,
  workspaceId: string,
  objectId: string,
  signal: AbortSignal,
): Promise<PagePeople> {
  return client.send(
    "POST",
    `/sync/${segment(workspaceId)}/ops/pagePeople`,
    (body) => {
      const answer = PHONE_READS.pagePeople.safeParse(okAnswer(body)?.result).data;
      return answer ? { names: answer.people.map(({ name }) => name), more: answer.more } : null;
    },
    { objectId },
    { signal },
  );
}

/**
 * Reads now and then every ten seconds, and shows each answer, or nobody after a read that failed. It stops for good
 * when the server has no such read or page. The returned end aborts a read on its way and shows nothing after.
 */
export function watchPagePeople(options: {
  read(signal: AbortSignal): Promise<PagePeople>;
  show(people: PagePeople | null): void;
}): () => void {
  const ended = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const next = async () => {
    let people: PagePeople | null = null;
    let gone = false;
    try {
      people = await options.read(ended.signal);
    } catch (error) {
      gone =
        error instanceof ServerError &&
        (error.problem === "not-found" || error.problem === "signed-out");
    }
    if (ended.signal.aborted) return;
    options.show(people);
    if (!gone) timer = setTimeout(() => void next(), PAGE_PEOPLE_EVERY_MS);
  };
  void next();
  return () => {
    ended.abort();
    clearTimeout(timer);
  };
}

/** Who else has this page open, or null for nobody. `objectId` is null while the page isn't live and in front. */
export function usePagePeople(
  signIn: SignIn,
  data: { readonly workspaceId: string; isOpen(): boolean } | null,
  objectId: string | null,
): PagePeople | null {
  const [shown, setShown] = useState<{
    readonly data: object;
    readonly objectId: string;
    readonly people: PagePeople;
  } | null>(null);
  useEffect(() => {
    if (!data || objectId === null) return;
    let end = () => {};
    const cancel = afterLaunch("canvas", () => {
      end = watchPagePeople({
        read: (signal) => readPagePeople(signIn.client, data.workspaceId, objectId, signal),
        show: (people) =>
          setShown(
            people && people.names.length + people.more > 0 && signIn.isCurrent() && data.isOpen()
              ? { data, objectId, people }
              : null,
          ),
      });
    });
    return () => {
      cancel();
      end();
      setShown(null);
    };
  }, [signIn, data, objectId]);
  // Checked as it draws too, so the render that leaves a page or its workspace already shows nobody.
  return shown && shown.data === data && shown.objectId === objectId ? shown.people : null;
}
