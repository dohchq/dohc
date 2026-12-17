import { describe, expect, it } from "vitest";
import { assertLoopbackOnlyDevServerCommand } from "./siteCommandValidation";

describe("assertLoopbackOnlyDevServerCommand", () => {
  it("rejects dev server commands that explicitly bind outside loopback", () => {
    expect(() => assertLoopbackOnlyDevServerCommand("vite", ["--host", "127.0.0.1"])).not.toThrow();
    expect(() => assertLoopbackOnlyDevServerCommand("vite", ["--host=localhost"])).not.toThrow();
    expect(() => assertLoopbackOnlyDevServerCommand("vite", ["--hostname", "::1"])).not.toThrow();
    expect(() => assertLoopbackOnlyDevServerCommand("vite", ["--host", "0.0.0.0"])).toThrow(
      /loopback/,
    );
    expect(() => assertLoopbackOnlyDevServerCommand("vite", ["--host=192.168.1.1"])).toThrow(
      /loopback/,
    );
    expect(() => assertLoopbackOnlyDevServerCommand("next", ["-H", "mysite.local"])).toThrow(
      /loopback/,
    );
    // A bare "--host" (no value at all — the last token, or immediately
    // followed by another flag) is unverifiable, not a known bind to "all
    // interfaces" — that claim asserted something this scanner never
    // actually observed. The message must name the flag instead.
    expect(() => assertLoopbackOnlyDevServerCommand("vite", ["--host"])).toThrow(
      /"--host" without a value/,
    );
    expect(() => assertLoopbackOnlyDevServerCommand("next", ["-h"])).toThrow(
      /"-h" without a value/,
    );
    expect(() => assertLoopbackOnlyDevServerCommand("vite", ["--host", "--port", "3000"])).toThrow(
      /"--host" without a value/,
    );
    // A genuinely empty INLINE value ("--host=") is different — the author
    // explicitly wrote an empty string, which a real tool commonly treats
    // as binding all interfaces, so "all interfaces" is still the accurate
    // claim there, unlike the unverifiable "no value at all" case above.
    expect(() => assertLoopbackOnlyDevServerCommand("vite", ["--host="])).toThrow(/all interfaces/);
    expect(() =>
      assertLoopbackOnlyDevServerCommand("vite", ["--host", "127.0.0.1", "--host", "0.0.0.0"]),
    ).toThrow(/loopback/);
    expect(() =>
      assertLoopbackOnlyDevServerCommand("vite", ["--host", "127.0.0.1", "--host", "127.0.0.1"]),
    ).not.toThrow();
  });

  it("validates nested shell statements and rejects non-loopback exports", () => {
    expect(() =>
      assertLoopbackOnlyDevServerCommand("sh", ["-c", "export HOST=0.0.0.0; vite"]),
    ).toThrow(/loopback/);
    expect(() =>
      assertLoopbackOnlyDevServerCommand("sh", ["-c", "true && HOST=0.0.0.0 vite"]),
    ).toThrow(/loopback/);
    expect(() =>
      assertLoopbackOnlyDevServerCommand("sh", [
        "-c",
        "sleep 1 & echo CHILD:$!; vite --host 127.0.0.1",
      ]),
    ).not.toThrow();
  });

  it("refuses passthrough wrappers outright — commands this scanner cannot statically re-parse", () => {
    // nice/stdbuf/timeout/sudo/doas each have their own prefix-attached,
    // value-carrying option grammar; nohup/setsid take next to none, but
    // are refused for the same reason — none of them share env's single,
    // already-implemented option grammar, and reimplementing each
    // utility's own isn't proportionate for a rare wrapper shape.
    for (const wrapper of ["nice", "nohup", "stdbuf", "timeout", "setsid", "sudo", "doas"]) {
      expect(() =>
        assertLoopbackOnlyDevServerCommand(wrapper, ["sh", "-c", "HOST=0.0.0.0 vite"]),
      ).toThrow(new RegExp(wrapper));
      expect(() =>
        assertLoopbackOnlyDevServerCommand(wrapper, ["vite", "--host", "127.0.0.1"]),
      ).toThrow(new RegExp(wrapper));
    }
    // timeout's own first operand is a duration, not part of the wrapped
    // command line at all — refused before ever reaching that far.
    expect(() =>
      assertLoopbackOnlyDevServerCommand("timeout", ["300", "sh", "-c", "HOST=0.0.0.0 vite"]),
    ).toThrow(/timeout/);
    // cross-env-shell re-joins its own remaining args into one shell string
    // with a plain space join before handing it to a shell — unlike env's
    // sh -c "already one token", that join cannot soundly reconstruct
    // whatever quoting the author originally wrote, so it's refused rather
    // than recursed into as a shell body.
    expect(() =>
      assertLoopbackOnlyDevServerCommand("cross-env-shell", ["HOST=0.0.0.0", "vite"]),
    ).toThrow(/cross-env-shell/);
    // env-cmd and dotenv both load their assignments from a CONFIG FILE
    // this validator never reads — there is no command-line token to scan
    // a HOST/HOSTNAME assignment out of, so both are refused outright
    // regardless of what (if anything) their own args contain.
    expect(() => assertLoopbackOnlyDevServerCommand("env-cmd", ["vite"])).toThrow(/env-cmd/);
    expect(() => assertLoopbackOnlyDevServerCommand("dotenv", ["--", "vite"])).toThrow(/dotenv/);
  });
});
