import { BrowserCard } from "@dohc/workspace-contracts/canvas";
import { expect, it } from "vitest";
import {
  cleanStartPageUrl,
  normalizeBrowserUrl,
  pageTitle,
  quoteExcerpt,
  safeBrowserTitle,
} from "./browserUrl";

const opened = (raw: string) => {
  const result = normalizeBrowserUrl(raw);
  return result.ok ? result.url : `error: ${result.error}`;
};

it.each([
  ["  example.com/docs ", "https://example.com/docs"],
  ["localhost:3000", "http://localhost:3000/"],
  ["localhost", "http://localhost/"],
  ["127.0.0.1:8080/app?x=1#top", "http://127.0.0.1:8080/app?x=1#top"],
  ["[::1]:5173", "http://[::1]:5173/"],
  ["example.com:8443", "https://example.com:8443/"],
  ["http://example.com", "http://example.com/"],
  ["HTTPS://Example.com/A", "https://example.com/A"],
  ["http://intranet/", "http://intranet/"],
])("opens %s as %s", (raw, url) => expect(opened(raw)).toBe(url));

it.each([
  ["", "Enter a web address."],
  ["   ", "Enter a web address."],
  ["javascript:alert(1)", "Use an address that starts with http:// or https://."],
  ["file:///C:/secret.txt", "Use an address that starts with http:// or https://."],
  ["data:text/html,hi", "Use an address that starts with http:// or https://."],
  ["mailto:a@example.com", "Use an address that starts with http:// or https://."],
  ["about:blank", "Use an address that starts with http:// or https://."],
  ["https://user:pass@example.com", "Remove the name and password from this address."],
  ["user@example.com", "Remove the name and password from this address."],
  ["intranet", "Enter a full web address, such as example.com."],
  ["https://./", "Use an address that starts with http:// or https://."],
  ["http://../x", "Use an address that starts with http:// or https://."],
  ["javascript:1", "Enter a full web address, such as example.com."],
  ["cats and dogs", "Web addresses can’t contain spaces."],
  ["example.com/\u0007", "Web addresses can’t contain spaces."],
])("refuses %j instead of searching the web", (raw, error) =>
  expect(opened(raw)).toBe(`error: ${error}`),
);

it("keeps addresses within the length a canvas card saves", () => {
  const fits = "https://example.com/" + "a".repeat(2048 - 20);
  expect(opened(fits)).toBe(fits);
  expect(BrowserCard.shape.browser.shape.url.safeParse(fits).success).toBe(true);
  expect(opened(fits + "a")).toBe(
    "error: This address is 2049 characters. A canvas browser keeps up to 2048.",
  );
});

it("saves a start page without its fragment or sign-in parameters", () => {
  expect(
    cleanStartPageUrl(
      "https://app.example.com/cb?Code=1&STATE=2&page=3&access_token=4&oauth_verifier=5&q=x#id_token=6",
    ),
  ).toBe("https://app.example.com/cb?page=3&q=x");
  expect(cleanStartPageUrl("https://example.com/?token=1")).toBe("https://example.com/");
  expect(cleanStartPageUrl("https://example.com/a b?x=%20")).toBeNull();
  expect(cleanStartPageUrl("https://example.com/docs?page=2")).toBe(
    "https://example.com/docs?page=2",
  );
  expect(cleanStartPageUrl("javascript:alert(1)")).toBeNull();
});

it("reads a page's title on one line and quotes its selection", () => {
  expect(pageTitle("  Docs\n\t– Intro  ")).toBe("Docs – Intro");
  expect(pageTitle("x".repeat(300))).toHaveLength(200);
  expect(quoteExcerpt("  one\ntwo  ")).toBe("> one\n> two");
  // Windows and old Mac line endings quote every line, with nothing left over.
  expect(quoteExcerpt("one\r\ntwo\rthree")).toBe("> one\n> two\n> three");
  expect(quoteExcerpt("   ")).toBe("");
  expect(quoteExcerpt("y".repeat(9000))).toHaveLength(8002);
});

it("drops credential parameters while keeping ordinary search filters", () => {
  const signed =
    "https://bucket.s3.amazonaws.com/f.pdf?X-Amz-Algorithm=AWS4&X-Amz-Credential=a%2F1&X-Amz-Security-Token=t" +
    "&X-Amz-Signature=s&X-Goog-Signature=g&client_secret=c&password=p&pwd=meetingPassword&jwt=j&ticket=k" +
    "&id_token=i&code=1&state=2&Session=x&%74oken=enc&apiKey=k&statement=keep&v=2";
  expect(cleanStartPageUrl(signed)).toBe(
    "https://bucket.s3.amazonaws.com/f.pdf?X-Amz-Algorithm=AWS4&statement=keep&v=2",
  );
  const filters =
    "https://example.com/search?author=Jane&keywords=birds&assignee=alice&design=demo&zipcode=10001&page=3&issue_state=open&token=fake&pwd=secret&JSESSIONID=j1&PHPSESSID=p1";
  expect(cleanStartPageUrl(filters)).toBe(
    "https://example.com/search?author=Jane&keywords=birds&assignee=alice&design=demo&zipcode=10001&page=3&issue_state=open",
  );
});

it("keeps the rest of an address exactly as written, at any length before cleaning", () => {
  const tildes = "https://example.com/p?list=" + "~".repeat(700) + "&a=b:c/d,e";
  expect(cleanStartPageUrl(tildes)).toBe(tildes);
  const callback =
    "https://app.example.com/cb?page=2&code=" + "x".repeat(2100) + "#id_token=" + "y".repeat(500);
  expect(cleanStartPageUrl(callback)).toBe("https://app.example.com/cb?page=2");
  const long = "https://example.com/" + "a".repeat(2049);
  expect(cleanStartPageUrl(long)).toBeNull();
  for (const bad of [
    "https://./",
    "http://../",
    "https://user:pw@example.com/",
    "https://a b.com/",
    "ftp://x.com/",
  ])
    expect(cleanStartPageUrl(bad)).toBeNull();
  const saved = cleanStartPageUrl(tildes)!;
  expect(BrowserCard.shape.browser.shape.url.safeParse(saved).success).toBe(true);
});

it("never takes a title Chromium made from the address", () => {
  const at = "http://127.0.0.1:1234/untitled?token=secret#private";
  expect(safeBrowserTitle("127.0.0.1:1234/untitled?token=secret#private", at)).toBe("");
  expect(safeBrowserTitle("127.0.0.1:1234", "http://127.0.0.1:1234/")).toBe("");
  expect(safeBrowserTitle("https://example.com/a?b=c", "https://example.com/a?b=c")).toBe("");
  expect(safeBrowserTitle("Signed in: sig=abcd1234", "https://example.com/?sig=abcd1234")).toBe("");
  expect(safeBrowserTitle("", at)).toBe("");
  expect(safeBrowserTitle("  Docs\n– Intro ", "https://example.com/docs?page=2")).toBe(
    "Docs – Intro",
  );
  expect(safeBrowserTitle("example.com tips", "https://example.com/")).toBe("example.com tips");
});
