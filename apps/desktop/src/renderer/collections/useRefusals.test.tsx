// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { recordShakes } from "@dohc/collection-views/testing/record-shakes";
import { useRefusals, type Refused } from "./useRefusals";

afterEach(() => document.body.replaceChildren());

it("shakes the nearest thing on show that stands for what was refused", () => {
  document.body.innerHTML = `<article class="cv-card"><header class="cv-head"></header><section>
    <div id="root"><div data-record-id="a"><p data-field="name"></p><p data-field="due"></p></div></div>
    <p data-unshown-changes></p><footer data-form-actions></footer>
  </section></article>`;
  const find = (selector: string) => document.querySelector(selector)!;
  const root = { current: find("#root") as HTMLElement };
  const { result } = renderHook(() => useRefusals(root));
  const shakes = (refused: Refused) => {
    const shaken = recordShakes();
    act(() => result.current(refused));
    return shaken;
  };
  expect(shakes({ recordId: "a", fields: ["due"] })).toEqual([find("[data-field=due]")]);
  // A field the view leaves out shows on its record.
  expect(shakes({ recordId: "a", fields: ["notes"] })).toEqual([find("[data-record-id]")]);
  expect(shakes({})).toEqual([find("[data-form-actions]")]);
  // A record out of view shows on the count of changes that aren't in view, or else on the widget.
  expect(shakes({ recordId: "z", fields: ["due"] })).toEqual([find("[data-unshown-changes]")]);
  find("[data-unshown-changes]").remove();
  expect(shakes({ recordId: "z", fields: ["due"] })).toEqual([find(".cv-head")]);
});
