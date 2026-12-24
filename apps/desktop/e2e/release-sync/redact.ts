// This repository's logs are public. Test and service output can hold sign-in codes, links and tokens, even
// if only for a server that has already gone. Run as a program, it cleans what is piped through it.
import { createInterface } from "node:readline";

export function redact(text: string): string {
  return (
    text
      .replace(/https?:\/\/[^\s"'<>]+/gu, (link) => {
        try {
          const { origin, pathname } = new URL(link);
          return pathname === "/" ? origin : `${origin}/[path removed]`;
        } catch {
          return "[link removed]";
        }
      })
      .replace(/((?:cookie|authorization):).*/giu, "$1 [removed]")
      .replace(/bearer\s+\S+/giu, "bearer [removed]")
      .replace(/(user_code(?:=|%3D))[^\s&"'<>]+/giu, "$1[removed]")
      // What the test typed. Playwright prints it when a field can't be filled in.
      .replace(/(\bfill\()"(?:[^"\\]|\\.)*"/gu, '$1"[removed]"')
      // Sign-in codes, as the app shows them and as the server stores them.
      .replace(/\b[A-Z0-9]{4}-?[A-Z0-9]{4}\b/gu, "[code removed]")
      .replace(/[^\s"'<>]+@[^\s"'<>]+/gu, "[address removed]")
      // With what follows a dot or a percent sign, so no part of a signed value stays.
      .replace(/[A-Za-z0-9_+=-]{28,}(?:[.%]+[A-Za-z0-9_+=-]+)*/gu, (value) =>
        /^[A-Z]+(?:_[A-Z]+)+$/u.test(value) ? value : "[value removed]",
      )
  );
}

if (import.meta.main)
  createInterface({ input: process.stdin }).on("line", (line) => console.log(redact(line)));
