import { afterEach, describe, expect, it, vi } from "vitest";
import { api, ApiError, type AgentStreamEvent } from "./api";
import type { AgentResponse } from "./types";

const response: AgentResponse = {
  agent_run_id: "run-1",
  question: "What should I buy?",
  answer: "Choose the first product.",
  plan: [],
  recommendations: [],
  citations: [],
  trace: [],
};

function sseResponse(frames: string[]) {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream({
      start(controller) {
        frames.forEach((frame) => controller.enqueue(encoder.encode(frame)));
        controller.close();
      },
    }),
    { status: 200 },
  );
}

/** Answers the identity request, then serves `stream` for the ask itself. */
function streamFetch(stream: Response) {
  return vi.fn((url: string) => Promise.resolve(
    url === "/api/session-memory/identity" ? new Response(JSON.stringify({ ready: true })) : stream,
  ));
}

describe("catalog filters", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("preserves JSON attributes and repeated brands when browsing", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("{}"));
    vi.stubGlobal("fetch", fetchMock);
    const attributes = { active_noise_cancellation: true, connectivity: ["Bluetooth"] };

    await api.catalog({ attributes, brands: ["Sonora", "AuriLogic"] }, 12, 12, "price_asc");

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = new URL(fetchMock.mock.calls[0][0], "https://mosaic.example");
    expect(JSON.parse(url.searchParams.get("attributes")!)).toEqual(attributes);
    expect(url.searchParams.getAll("brands")).toEqual(["Sonora", "AuriLogic"]);
    expect(url.searchParams.get("offset")).toBe("12");
    expect(url.searchParams.get("sort")).toBe("price_asc");
  });
});

describe("structured error details", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ["a string", "Product not found", "Product not found"],
    [
      "a validation list",
      [{ type: "int_parsing", loc: ["path", "product_id"], msg: "Input should be a valid integer" }],
      "Input should be a valid integer",
    ],
    ["an object with a message", { message: "Search is unavailable" }, "Search is unavailable"],
    ["an object with no text", { code: 7 }, "Request failed with HTTP 422"],
  ])("never prints [object Object] for %s", async (_label, detail, expected) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ detail }), { status: 422 }),
    ));

    const failure = await api.product(1).catch((cause: unknown) => cause);

    expect(failure).toBeInstanceOf(ApiError);
    expect((failure as ApiError).message).toBe(expected);
    expect((failure as ApiError).status).toBe(422);
  });
});

describe("agentStream", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("keeps the persisted failed run id on a terminal error", async () => {
    vi.stubGlobal("fetch", streamFetch(sseResponse([
      'event: error\ndata: {"detail":"Grounding refused","agent_run_id":"failed-run","code":"grounding_contract"}\n\n',
    ])));
    await expect(api.agentStream("question", {}, () => {})).rejects.toMatchObject({
      message: "Grounding refused", agentRunId: "failed-run", status: 503,
    });
  });

  it("carries the server's code and status on a rejected stream", async () => {
    vi.stubGlobal("fetch", streamFetch(sseResponse([
      'event: error\ndata: {"code":"request_rejected","status":429,"detail":"Too many runs"}\n\n',
    ])));
    await expect(api.agentStream("question", {}, () => {})).rejects.toMatchObject({
      message: "Too many runs", status: 429, code: "request_rejected",
    });
  });

  it("keeps the agent setup code so the panel can show the next step", async () => {
    vi.stubGlobal("fetch", streamFetch(sseResponse([
      'event: error\ndata: {"code":"agent_setup","detail":"Your Retrieval agent is not built yet.","agent_run_id":"setup-run"}\n\n',
    ])));
    await expect(api.agentStream("question", {}, () => {})).rejects.toMatchObject({
      code: "agent_setup", status: 503, agentRunId: "setup-run",
    });
  });

  it("keeps the agent setup code when the service refuses before the stream starts", async () => {
    // Before a deploy, Lab 3 is refused with an HTTP 503 rather than an `error` event.
    const detail = "Your Retrieval agent has not been deployed since Lab 3 started at 10:00 UTC.";
    vi.stubGlobal("fetch", streamFetch(new Response(
      JSON.stringify({ code: "agent_setup", detail }),
      { status: 503, headers: { "Content-Type": "application/json" } },
    )));
    await expect(api.agentStream("question", {}, () => {})).rejects.toMatchObject({
      code: "agent_setup", status: 503, message: detail,
    });
  });

  it("rejects a clean EOF that arrives before the complete event", async () => {
    vi.stubGlobal(
      "fetch",
      streamFetch(
        sseResponse([
          `event: answer_start\ndata: ${JSON.stringify({ response })}\n\n`,
          `event: answer_delta\ndata: ${JSON.stringify({ delta: "partial" })}\n\n`,
        ]),
      ),
    );

    const events: AgentStreamEvent[] = [];
    const error = await api
      .agentStream("question", {}, (event) => events.push(event))
      .catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({
      status: 503,
      message: "Retrieval agent stream ended before the completion event was received",
    });
    expect(events.map((event) => event.type)).toEqual([
      "answer_start",
      "answer_delta",
    ]);
  });

  it("accepts a stream only after dispatching its complete event", async () => {
    vi.stubGlobal(
      "fetch",
      streamFetch(
        sseResponse([
          `event: complete\ndata: ${JSON.stringify({ response })}\n\n`,
        ]),
      ),
    );

    const events: AgentStreamEvent[] = [];
    await api.agentStream("question", {}, (event) => events.push(event));

    expect(events).toEqual([{ type: "complete", response }]);
  });

  it("passes on the service's notice before the answer", async () => {
    const detail = "This answer comes from the reference Retrieval agent this account was "
      + "prepared with.";
    const notice = { code: "reference_agent", title: "Reference Retrieval agent", detail };
    vi.stubGlobal(
      "fetch",
      streamFetch(
        sseResponse([
          `event: notice\ndata: ${JSON.stringify(notice)}\n\n`,
          `event: complete\ndata: ${JSON.stringify({ response })}\n\n`,
        ]),
      ),
    );

    const events: AgentStreamEvent[] = [];
    await api.agentStream("question", {}, (event) => events.push(event));

    expect(events).toEqual([
      { type: "notice", ...notice },
      { type: "complete", response },
    ]);
  });

  it("turns an unreadable event into a bounded error instead of a SyntaxError", async () => {
    vi.stubGlobal("fetch", streamFetch(sseResponse(["event: stage\ndata: {not json\n\n"])));
    const error = await api.agentStream("question", {}, () => {}).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({
      status: 503, message: "Retrieval agent stream sent an unreadable event",
    });
  });

  it("cancels the response body when an error event ends the stream", async () => {
    const cancel = vi.fn();
    const encoder = new TextEncoder();
    const open = new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('event: error\ndata: {"detail":"Grounding refused"}\n\n'));
      },
      cancel,
    }), { status: 200 });
    vi.stubGlobal("fetch", streamFetch(open));

    await expect(api.agentStream("question", {}, () => {})).rejects.toMatchObject({
      message: "Grounding refused",
    });
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("skips a notice that carries neither a title nor a detail", async () => {
    vi.stubGlobal("fetch", streamFetch(sseResponse([
      'event: notice\ndata: {"code":"reference_agent"}\n\n',
      `event: complete\ndata: ${JSON.stringify({ response })}\n\n`,
    ])));
    const events: AgentStreamEvent[] = [];
    await api.agentStream("question", {}, (event) => events.push(event));

    expect(events).toEqual([{ type: "complete", response }]);
  });

  describe("frame boundaries", () => {
    const complete = `event: complete\ndata: ${JSON.stringify({ response })}`;

    it("reads two frames that arrive in one chunk", async () => {
      const delta = `event: answer_delta\ndata: ${JSON.stringify({ delta: "hi" })}`;
      vi.stubGlobal("fetch", streamFetch(sseResponse([`${delta}\n\n${complete}\n\n`])));
      const events: AgentStreamEvent[] = [];
      await api.agentStream("question", {}, (event) => events.push(event));

      expect(events.map((event) => event.type)).toEqual(["answer_delta", "complete"]);
    });

    it("reads one frame that is split across two chunks", async () => {
      const text = `${complete}\n\n`;
      const cut = Math.floor(text.length / 2);
      vi.stubGlobal("fetch", streamFetch(sseResponse([text.slice(0, cut), text.slice(cut)])));
      const events: AgentStreamEvent[] = [];
      await api.agentStream("question", {}, (event) => events.push(event));

      expect(events).toEqual([{ type: "complete", response }]);
    });

    it("reads CRLF-framed events the same as LF", async () => {
      const delta = `event: answer_delta\ndata: ${JSON.stringify({ delta: "hi" })}`;
      const crlf = `${delta}\n\n${complete}\n\n`.replace(/\n/g, "\r\n");
      vi.stubGlobal("fetch", streamFetch(sseResponse([crlf])));
      const events: AgentStreamEvent[] = [];
      await api.agentStream("question", {}, (event) => events.push(event));

      expect(events).toEqual([
        { type: "answer_delta", delta: "hi" },
        { type: "complete", response },
      ]);
    });

    it("reads a CRLF pair that is split between two chunks", async () => {
      const crlf = `${complete}\n\n`.replace(/\n/g, "\r\n");
      const cut = crlf.indexOf("\r\n") + 1;
      vi.stubGlobal("fetch", streamFetch(sseResponse([crlf.slice(0, cut), crlf.slice(cut)])));
      const events: AgentStreamEvent[] = [];
      await api.agentStream("question", {}, (event) => events.push(event));

      expect(events).toEqual([{ type: "complete", response }]);
    });
  });

  it("ignores frames after the terminal complete event", async () => {
    vi.stubGlobal(
      "fetch",
      streamFetch(
        sseResponse([
          `event: complete\ndata: ${JSON.stringify({ response })}\n\n`
          + `event: answer_delta\ndata: ${JSON.stringify({ delta: "late" })}\n\n`,
        ]),
      ),
    );

    const events: AgentStreamEvent[] = [];
    await api.agentStream("question", {}, (event) => events.push(event));

    expect(events).toEqual([{ type: "complete", response }]);
  });

  // A follow-up carries the first turn's session, and the server continues a
  // session only for the browser that owns it. With memory off the first turn
  // used to run with no owner, so every follow-up in a new browser was a 404.
  it("establishes the browser identity before every ask, memory on or off", async () => {
    const fetchMock = vi.fn((url: string) => streamFetch(
      sseResponse([`event: complete\ndata: ${JSON.stringify({ response })}\n\n`]),
    )(url));
    vi.stubGlobal("fetch", fetchMock);

    await api.agentStream("question", {}, () => {});
    await api.agentStream("follow-up", {}, () => {}, undefined, { sessionId: "session-1" });

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "/api/session-memory/identity",
      "/api/agent/answer/stream",
      "/api/session-memory/identity",
      "/api/agent/answer/stream",
    ]);
  });

  it("passes the backwards-compatible final options signal to fetch", async () => {
    const controller = new AbortController();
    const fetchMock = streamFetch(
      sseResponse([
        `event: complete\ndata: ${JSON.stringify({ response })}\n\n`,
      ]),
    );
    vi.stubGlobal("fetch", fetchMock);

    await api.agentStream(
      "question",
      {},
      () => {},
      undefined,
      { signal: controller.signal },
    );

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/agent/answer/stream",
      expect.objectContaining({ signal: controller.signal }),
    );
  });
});

describe("the lab gate's reads", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  /** A server that never answers until the browser gives up on the request. */
  function silentFetch() {
    return vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    }));
  }

  it.each([
    ["the lab state", () => api.labsState()],
    ["a saved search's record", () => api.retrievalEvent("event-1")],
  ])("gives up on %s after twenty seconds, so the card can offer a retry", async (_name, read) => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", silentFetch());
    const outcome = read().then(() => "answered", (error: unknown) => error);
    await vi.advanceTimersByTimeAsync(19_999);
    let settled = false;
    void outcome.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const error = await outcome;
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).message).toBe("No answer within 20 seconds; try again.");
  });

  it("does not hold a timer once the lab state answers", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ labs: [] }))));
    await api.labsState();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("saved support", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("reads one run's saved quotes with a plain GET and nothing else", async () => {
    const body = { agent_run_id: "run 1", citations: [{ number: 1, quotes: ["90W charging"] }] };
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify(body)));
    vi.stubGlobal("fetch", fetchMock);

    await expect(api.savedSupport("run 1")).resolves.toEqual(body);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/api/agent-turns/run%201/saved-support");
    expect(init?.method).toBeUndefined();
    expect(init?.body).toBeUndefined();
  });
});

describe("saved answers", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("reads this browser's saved answers with a plain GET and nothing else", async () => {
    const body = { products: [{ product_id: 1, agent_run_id: null }], runs: [] };
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify(body)));
    vi.stubGlobal("fetch", fetchMock);

    await expect(api.savedAnswers()).resolves.toEqual(body);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/api/labs/saved-answers");
    expect(init?.method).toBeUndefined();
    expect(init?.body).toBeUndefined();
  });
});
