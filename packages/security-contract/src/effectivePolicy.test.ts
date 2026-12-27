import { describe, expect, it } from "vitest";
import {
  parseFilesPolicy,
  parseVisibilityPolicy,
  policyAdmitsNewFile,
  policyHidesFile,
  policyGlobMatches,
  policyShowsInSearch,
  resolveEffectivePolicy,
  validatePolicyGlob,
  type FilesPolicyRule,
  type PolicyParseResult,
  type VisibilityPolicyRule,
} from "./effectivePolicy";
import { prepareVisibilityPolicy } from "./visibilityPolicy";

function expectReject(result: PolicyParseResult<unknown>, pattern?: RegExp): void {
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.errors.length).toBeGreaterThan(0);
    if (pattern) expect(result.errors.join("\n")).toMatch(pattern);
  }
}

describe("workspace engine effective policy parsing", () => {
  it("reads current and missing versions and refuses newer versions", () => {
    const rules = [{ path: "private/**", tracked: false }];
    const text = 'version = 1\n[[rule]]\npath = "private/**"\ntracked = false\n';
    expect(parseFilesPolicy(text)).toEqual({ ok: true, rules });
    expect(parseFilesPolicy(text.replace(/^version = 1\r?\n/, ""))).toEqual({ ok: true, rules });
    expect(parseFilesPolicy(text.replace("version = 1", "version = 2"))).toEqual({
      ok: false,
      errors: ["files.toml uses a newer version. Update dohc to read this file."],
    });
  });
  it("accepts well-formed files and visibility policy files", () => {
    expect(
      parseFilesPolicy(`
        [[rule]]
        path = "drafts/**"
        tracked = false
        searchable = false

        [[rule]]
        path = "docs/*.md"
        searchable = true
      `),
    ).toEqual({
      ok: true,
      rules: [
        { path: "drafts/**", tracked: false, searchable: false },
        { path: "docs/*.md", searchable: true },
      ],
    });

    expect(
      parseVisibilityPolicy(`
        [[rule]]
        path = "private/**"
        visibility = "hidden"
        export = "redacted"
      `),
    ).toEqual({
      ok: true,
      rules: [{ path: "private/**", visibility: "hidden", export: "redacted" }],
    });
  });

  it("rejects malformed files policy shapes without partial application", () => {
    const cases: Array<[string, RegExp]> = [
      ['[[rule]\npath = "x.md"\n', /invalid TOML/],
      ['version = true\n[[rule]]\npath = "x.md"\n', /files.toml has an invalid version/],
      ['rule = "not-array"\n', /array/],
      ["[[rule]]\ntracked = false\n", /path is required/],
      ['[[rule]]\npath = "x.md"\nmode = true\n', /unknown key/],
      ['[[rule]]\npath = "x.md"\ntracked = "false"\n', /tracked must be a boolean/],
      ['[[rule]]\npath = "bad/**/x.md"\ntracked = false\n', /invalid path glob/],
      ['[[rule]]\npath = "ok.md"\ntracked = false\n[[rule]]\npath = "bad["\n', /invalid path glob/],
    ];
    for (const [text, pattern] of cases) {
      expectReject(parseFilesPolicy(text), pattern);
    }
  });

  it("rejects malformed visibility policy shapes without partial application", () => {
    const cases: Array<[string, RegExp]> = [
      ['other = true\n[[rule]]\npath = "x.md"\n', /unknown top-level key/],
      ['rule = "not-array"\n', /array/],
      ['[[rule]]\nexport = "included"\n', /path is required/],
      ['[[rule]]\npath = "x.md"\ntracked = true\n', /unknown key/],
      ['[[rule]]\npath = "x.md"\nvisibility = true\n', /visibility/],
      ['[[rule]]\npath = "x.md"\nexport = "public"\n', /export/],
      ['[[rule]]\npath = "../x.md"\nvisibility = "hidden"\n', /invalid path glob/],
      [
        '[[rule]]\npath = "ok.md"\nvisibility = "hidden"\n[[rule]]\npath = "bad?"\n',
        /invalid path glob/,
      ],
    ];
    for (const [text, pattern] of cases) {
      expectReject(parseVisibilityPolicy(text), pattern);
    }
  });
});

describe("workspace engine policy globs", () => {
  it.each([
    ["notes/*.md", "notes/a.md", true],
    ["notes/*.md", "notes/sub/a.md", false],
    ["secrets/**", "secrets/sub/y.md", true],
  ])("matches %s against %s as %s", (pattern, path, shouldMatch) => {
    expect(validatePolicyGlob(pattern)).toEqual({ ok: true });
    expect(policyGlobMatches(pattern, path)).toBe(shouldMatch);
  });
});

describe("workspace engine effective policy precedence", () => {
  it("applies floor before policy before defaults", () => {
    const filesPolicy: FilesPolicyRule[] = [
      { path: "**", tracked: true, searchable: true },
      { path: "docs/**", searchable: false },
      { path: "docs/private.md", tracked: false },
    ];
    const visibilityPolicy: VisibilityPolicyRule[] = [
      { path: "**", visibility: "visible", export: "included" },
      { path: "docs/**", visibility: "hidden", export: "redacted" },
    ];

    expect(
      resolveEffectivePolicy({
        path: ".env",
        filesPolicy,
        visibilityPolicy,
      }),
    ).toMatchObject({
      floor: "secret",
      tracked: false,
      searchable: false,
      visibility: "hidden",
      export: "excluded",
    });
    expect(
      resolveEffectivePolicy({
        path: ".dohc/files.toml",
        filesPolicy,
        visibilityPolicy,
      }),
    ).toMatchObject({
      floor: "ignored",
      tracked: false,
      searchable: false,
      visibility: "hidden",
      export: "excluded",
    });
    expect(
      resolveEffectivePolicy({
        path: "docs/guide.md",
        filesPolicy,
        visibilityPolicy,
      }),
    ).toMatchObject({
      floor: "tracked",
      tracked: true,
      searchable: false,
      visibility: "hidden",
      export: "redacted",
    });
    expect(
      resolveEffectivePolicy({
        path: "docs/private.md",
        filesPolicy,
        visibilityPolicy,
      }),
    ).toMatchObject({
      floor: "tracked",
      tracked: false,
      versioned: false,
      captureOwned: false,
      searchable: false,
    });
    expect(resolveEffectivePolicy({ path: "notes/public.md" })).toMatchObject({
      floor: "tracked",
      tracked: true,
      searchable: true,
      visibility: "visible",
      export: "included",
    });
  });
});

describe("rules on a disk that ignores case", () => {
  it("keeps the stricter listing verdict after ordered exceptions in each spelling", () => {
    const rules: VisibilityPolicyRule[] = [
      { path: "docs/private/**", visibility: "hidden", export: "excluded" },
      { path: "Docs/Private/open.md", visibility: "visible" },
      { path: "CAFE\u0301/*.MD", visibility: "hidden" },
    ];
    const exact = prepareVisibilityPolicy(rules);
    const insensitive = prepareVisibilityPolicy(rules, true);
    expect(exact("Docs/Private/a.md").visibility).toBe("visible");
    expect(insensitive("Docs/Private/a.md")).toEqual({ visibility: "hidden", export: "included" });
    expect(insensitive("docs/private/open.md")).toEqual({
      visibility: "hidden",
      export: "excluded",
    });
    expect(insensitive("Docs/Private/open.md").visibility).toBe("visible");
    expect(insensitive("café/a.md").visibility).toBe("hidden");
  });

  it.each([
    ["docs/private/a.md", "docs/private/**", false],
    ["Docs/private/a.md", "docs/private/**", false],
    ["docs/private/a.md", "Docs/PRIVATE/**", false],
    ["docs/open/a.md", "Docs/PRIVATE/**", true],
    ["caf\u00e9/a.md", "CAFE\u0301/*.MD", false],
  ])("lets a new file at %s in under a rule for %s: %s", (path, rule, admitted) => {
    const filesPolicy = [{ path: rule, tracked: false }];
    expect(policyAdmitsNewFile({ path, filesPolicy, ignoresCase: true })).toBe(admitted);
  });

  it("never lets in more under another spelling", () => {
    const filesPolicy = [
      { path: "**", tracked: false },
      { path: "Notes/**", tracked: true },
    ];
    const admits = (path: string) => policyAdmitsNewFile({ path, filesPolicy, ignoresCase: true });
    expect(admits("Notes/a.md")).toBe(true);
    expect(admits("notes/a.md")).toBe(false);
  });

  it("keeps two folders apart on a disk that does", () => {
    const rules = {
      path: "Docs/private/a.md",
      filesPolicy: [{ path: "docs/private/**", tracked: false, searchable: false }],
    };
    expect(policyAdmitsNewFile({ ...rules, ignoresCase: false })).toBe(true);
    expect(policyShowsInSearch({ ...rules, ignoresCase: false })).toBe(true);
    expect(policyShowsInSearch({ ...rules, ignoresCase: true })).toBe(false);
    const visibilityPolicy = [{ path: "docs/Hidden/**", visibility: "hidden" as const }];
    const hides = (path: string, ignoresCase: boolean) =>
      policyHidesFile({ path, visibilityPolicy, ignoresCase });
    expect(hides("docs/Hidden/a.md", false)).toBe(true);
    expect(hides("docs/hidden/a.md", false)).toBe(false);
    expect(hides("docs/hidden/a.md", true)).toBe(true);
    expect(hides("docs/open/a.md", true)).toBe(false);
  });
});
