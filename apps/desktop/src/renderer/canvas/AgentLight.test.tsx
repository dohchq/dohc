// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { AgentLight, AgentLightsContext } from "./AgentLight";
import { createAgentLights } from "./agentLights";

afterEach(cleanup);
const card = <AgentLight id="p" source={{ kind: "room" }} privateThread={undefined} zoom={1} />;
const shown = () => document.querySelectorAll(".cv-light").length;

it("draws the light of its own Room, already on when it mounts mid-run", () => {
  const lights = createAgentLights();
  lights.live("room:r", "run", true);
  render(
    <AgentLightsContext value={{ lights, canvasId: "c", roomId: "r" }}>{card}</AgentLightsContext>,
  );
  expect(shown()).toBe(1);
  cleanup();
  render(
    <AgentLightsContext value={{ lights, canvasId: "d", roomId: "s" }}>{card}</AgentLightsContext>,
  );
  expect(shown()).toBe(0);
  act(() => lights.live("room:s", "run", true));
  expect(shown()).toBe(1);
});

it("draws nothing on a canvas shared with someone", () => {
  render(card);
  expect(shown()).toBe(0);
});
