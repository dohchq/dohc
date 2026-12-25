// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { DecisionStatus } from "./ChatPosts";

afterEach(cleanup);

it("doesn't take focus back later when the chosen number is pressed twice", () => {
  const poll = (atMs: number) => (
    <>
      <DecisionStatus
        testIdPrefix="room"
        decision={{ threadId: "t", messageId: "m", state: "open", atMs, options: ["20", "50"] }}
        onAnswerOption={() => undefined}
      />
      <input aria-label="Message" />
    </>
  );
  const { rerender } = render(poll(1));
  fireEvent.keyDown(screen.getByRole("button", { name: /^20/u }), { key: "1" });
  const send = screen.getByTestId("room-poll-send");
  expect(document.activeElement).toBe(send);
  fireEvent.keyDown(send, { key: "1" });
  const message = screen.getByLabelText("Message");
  message.focus();
  rerender(poll(2));
  expect(document.activeElement).toBe(message);
});
