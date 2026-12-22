// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useSoftReveal } from "./softReveal";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("finishes when text arrives between the last frame and React's commit", () => {
  let queued: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => queued.push(callback));
  vi.stubGlobal("cancelAnimationFrame", () => { queued = []; });
  let now = 0;
  const frame = () => {
    const run = queued;
    queued = [];
    now += 64;
    run.forEach((callback) => callback(now));
  };
  const answer = "Alpha beta gamma delta. The end of the answer.";
  const { result, rerender } = renderHook(
    ({ text, streaming }) => useSoftReveal(text, streaming, true, false),
    { initialProps: { text: "Alpha ", streaming: true } },
  );
  act(frame);
  act(() => { frame(); rerender({ text: "Alpha beta gamma delta.", streaming: true }); });
  rerender({ text: answer, streaming: false });
  for (let index = 0; index < 500; index += 1) act(frame);

  expect(result.current.text).toBe(answer);
  expect(result.current.done).toBe(true);
  expect(queued).toHaveLength(0);
});
