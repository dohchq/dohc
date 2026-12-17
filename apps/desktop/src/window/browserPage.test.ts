// @vitest-environment jsdom
import { expect, it } from "vitest";
import {
  CHOOSE,
  frameAddresses,
  keyEvents,
  passwordFields,
  snapshotNodes,
  type AXNode,
} from "./browserPage";

const value = (v: unknown) => ({ value: v });

it("flattens the accessibility tree without passwords, another frame's values or repeated text", () => {
  const nodes: AXNode[] = [
    {
      nodeId: "1",
      role: value("RootWebArea"),
      name: value("Shop"),
      childIds: ["2", "3", "4", "9"],
      backendDOMNodeId: 1,
      frameId: "main",
    },
    {
      nodeId: "2",
      parentId: "1",
      role: value("link"),
      name: value("Cart"),
      childIds: ["2a"],
      backendDOMNodeId: 2,
    },
    { nodeId: "2a", parentId: "2", role: value("StaticText"), name: value("Cart") },
    {
      nodeId: "3",
      parentId: "1",
      role: value("textbox"),
      name: value("Password"),
      value: value("hunter2"),
      backendDOMNodeId: 3,
    },
    { nodeId: "4", parentId: "1", role: value("generic"), childIds: ["5"] },
    {
      nodeId: "5",
      parentId: "4",
      role: value("checkbox"),
      name: value("Gift"),
      backendDOMNodeId: 5,
      properties: [
        { name: "checked", value: value("true") },
        { name: "disabled", value: value(false) },
      ],
    },
    { nodeId: "9", parentId: "1", role: value("Iframe"), childIds: ["10"] },
    { nodeId: "10", parentId: "9", role: value("RootWebArea"), frameId: "ads", childIds: ["11"] },
    {
      nodeId: "11",
      parentId: "10",
      role: value("textbox"),
      name: value("Email"),
      value: value("a@b.example"),
      backendDOMNodeId: 11,
    },
    { nodeId: "12", role: value("paragraph"), ignored: true },
  ];
  const refs: number[] = [];
  const result = snapshotNodes(nodes, {
    mainFrameId: "main",
    passwords: new Set([3]),
    maxNodes: 250,
    ref: (id) => (refs.push(id), `e${refs.length}`),
  });
  expect(result).toEqual({
    truncated: false,
    nodes: [
      { ref: "e1", role: "RootWebArea", name: "Shop", depth: 0 },
      { ref: "e2", role: "link", name: "Cart", depth: 1 },
      { ref: "e3", role: "textbox", name: "Password", depth: 1 },
      { ref: "e4", role: "checkbox", name: "Gift", states: ["checked"], depth: 1 },
      { role: "Iframe", depth: 1 },
      { role: "RootWebArea", depth: 2 },
      { ref: "e5", role: "textbox", name: "Email", depth: 3 },
    ],
  });
  expect(JSON.stringify(result)).not.toMatch(/hunter2|a@b/u);
  const capped = snapshotNodes(nodes, {
    mainFrameId: "main",
    passwords: new Set(),
    maxNodes: 2,
    ref: () => "r",
  });
  expect(capped).toMatchObject({ truncated: true, nodes: [{}, {}] });
});

it("finds password fields in shadow roots and same-process frames", () => {
  const input = (backendNodeId: number, type: string) => ({
    backendNodeId,
    nodeName: "INPUT",
    attributes: ["name", "type", "TYPE", type],
  });
  const root = {
    backendNodeId: 1,
    nodeName: "#document",
    children: [
      input(2, "text"),
      { backendNodeId: 3, nodeName: "DIV", shadowRoots: [{ ...input(4, "Password") }] },
      {
        backendNodeId: 5,
        nodeName: "IFRAME",
        contentDocument: {
          backendNodeId: 6,
          nodeName: "#document",
          children: [input(7, "password")],
        },
      },
      { backendNodeId: 8, nodeName: "SPAN", attributes: ["type", "password"] },
    ],
  };
  expect([...passwordFields(root)].sort()).toEqual([4, 7]);
});

it("presses only the keys dohc names and single characters", () => {
  expect(keyEvents("Enter")).toEqual({
    down: { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" },
    up: { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 },
  });
  expect(keyEvents("ArrowDown")?.down).toMatchObject({
    type: "rawKeyDown",
    windowsVirtualKeyCode: 40,
  });
  expect(keyEvents("a")?.down).toEqual({
    type: "keyDown",
    key: "a",
    windowsVirtualKeyCode: 65,
    text: "a",
  });
  for (const name of ["toString", "constructor", "F13", "", "ab"])
    expect(keyEvents(name)).toBeNull();
});

it("lists every frame's address and the origin it runs as", () => {
  const tree = {
    frame: { id: "main", url: "https://shop.example/", securityOrigin: "https://shop.example" },
    childFrames: [
      { frame: { id: "a", url: "about:blank", securityOrigin: "https://drive.dohc.computer" } },
      {
        frame: { id: "b", url: "https://ads.example/" },
        childFrames: [{ frame: { id: "c", url: "blob:x" } }],
      },
    ],
  };
  expect(frameAddresses(tree)).toEqual([
    "https://shop.example/",
    "https://shop.example",
    "about:blank",
    "https://drive.dohc.computer",
    "https://ads.example/",
    "",
    "blob:x",
    "",
  ]);
});

it("chooses options on a list only as a person could", () => {
  document.body.innerHTML = `
    <select id="one"><option value="s">Small</option><option value="m">Medium</option>
      <option value="l" disabled>Large</option></select>
    <select id="many" multiple><option value="a">A</option><option value="b">B</option></select>
    <select id="off" disabled><option value="x">X</option></select>
    <input id="text" value="t">`;
  const choose = new Function(`return (${CHOOSE})`)() as (
    this: Element,
    values: string[],
  ) => string;
  const at = (id: string) => document.getElementById(id) as HTMLSelectElement;
  const changes: string[] = [];
  at("one").addEventListener("change", () => changes.push(at("one").value));
  expect(choose.call(at("one"), ["Medium"])).toBe("");
  expect(changes).toEqual(["m"]);
  expect(choose.call(at("one"), ["l"])).toBe("That option is disabled.");
  expect(choose.call(at("one"), ["xl"])).toBe(
    "This list has no such option; take a fresh snapshot.",
  );
  expect(choose.call(at("one"), ["s", "m"])).toBe("Choose exactly one option on this list.");
  expect(choose.call(at("off"), ["x"])).toBe("This list is disabled.");
  expect(choose.call(at("text"), ["t"])).toBe("Choose options on a list; take a fresh snapshot.");
  expect(at("one").value).toBe("m");
  expect(changes).toEqual(["m"]);
  expect(choose.call(at("many"), ["a", "b"])).toBe("");
  expect([...at("many").selectedOptions].map((option) => option.value)).toEqual(["a", "b"]);
});
