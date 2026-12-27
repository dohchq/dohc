export type Option = { title: string; detail: string; included: boolean };
export type Rating = "love" | "yes" | "no";
export type Reply = { name: string; ratings: Rating[]; note: string };
export type Draft = { title: string; intro: string; options: Option[]; followUp: string | null };
export type Plan = Draft & {
  id: number;
  version: number;
  stage: "Draft" | "Open" | "Closed" | "Decided";
  myVote: Rating[] | null;
  replies: Reply[];
  choice: string | null;
  message: string | null;
};

export function compare(options: Option[], replies: Reply[]) {
  const ranked = options
    .filter((o) => o.included)
    .map((o, i) => {
      const who = (rating: Rating) =>
        replies.filter((r) => r.ratings[i] === rating).map((r) => r.name);
      return { ...o, love: who("love"), yes: who("yes"), no: who("no") };
    })
    .sort((a, b) => a.no.length - b.no.length || b.love.length - a.love.length);
  const possible = ranked.filter((o) => !o.no.length);
  const favorites = possible.filter((o) => o.love.length === possible[0].love.length);
  return { ranked, possible, favorites };
}
