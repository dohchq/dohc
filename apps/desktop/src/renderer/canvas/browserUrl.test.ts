import { expect, it } from "vitest";
import { cleanStartPageUrl, normalizeBrowserUrl, safeBrowserTitle } from "./browserUrl";

const opened = (raw: string) => {
  const result = normalizeBrowserUrl(raw);
  return result.ok ? result.url : `error: ${result.error}`;
};

it.each([
  ["  example.com/docs ", "https://example.com/docs"],
  ["localhost:3000", "http://localhost:3000/"],
])("opens %s as %s", (raw, url) => expect(opened(raw)).toBe(url));

it.each([
  ["javascript:alert(1)", "Use an address that starts with http:// or https://."],
  ["file:///C:/secret.txt", "Use an address that starts with http:// or https://."],
  ["https://user:pass@example.com", "Remove the name and password from this address."],
])("refuses %j instead of searching the web", (raw, error) =>
  expect(opened(raw)).toBe(`error: ${error}`),
);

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
