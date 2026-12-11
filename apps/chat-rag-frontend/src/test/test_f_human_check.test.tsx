import {
  act,
  cleanup,
  fireEvent,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  clearHumanPass,
  fetchHumanConfig,
  getHumanPass,
  HUMAN_PASS_HEADER,
  setHumanPass,
  verifyHuman,
} from "../api/human";
import { ChatPanel } from "../components/ChatPanel";
import { HumanCheck } from "../components/HumanCheck";
import { renderWithLocale } from "./renderWithLocale";

const SITE_KEY = "1x00000000000000000000AA";
const PASS = "payload.signature";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function sse(body: string): Response {
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(body));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

const STREAM_BODY =
  'data: {"token":"Hello"}\n\ndata: {"sources":[]}\n\ndata: {"done":true}\n\n';

function mockFetch(enabled: boolean) {
  return vi.fn<
    (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
  >((input) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.includes("/api/v1/human/config")) {
      return Promise.resolve(
        json({
          enabled,
          provider: "turnstile",
          site_key: enabled ? SITE_KEY : "",
        }),
      );
    }
    if (url.includes("/api/v1/human/verify")) {
      return Promise.resolve(
        json({ human_pass: PASS, expires_at: Date.now() / 1000 + 3600 }),
      );
    }
    if (url.includes("/api/v1/ask/stream")) {
      return Promise.resolve(sse(STREAM_BODY));
    }
    if (url.includes("/api/v1/warm")) {
      return Promise.resolve(json({ status: "warming" }));
    }
    return Promise.resolve(json({ tags: [] }));
  });
}

function askCalls(fetchMock: ReturnType<typeof mockFetch>) {
  return fetchMock.mock.calls.filter(([input]) =>
    String(input).includes("/api/v1/ask/stream"),
  );
}

async function ask(question: string) {
  fireEvent.change(screen.getByLabelText(/question|pregunta/i), {
    target: { value: question },
  });
  fireEvent.click(screen.getByTestId("chat-ask-submit"));
}

describe("F-HUMAN are-you-human check", () => {
  beforeEach(() => {
    clearHumanPass();
  });

  afterEach(() => {
    cleanup();
    clearHumanPass();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    delete window.turnstile;
  });

  it("asks without a check when the backend has it off", async () => {
    const fetchMock = mockFetch(false);
    vi.stubGlobal("fetch", fetchMock);
    renderWithLocale(<ChatPanel />);
    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some(([u]) =>
          String(u).includes("/api/v1/human/config"),
        ),
      ).toBe(true);
    });

    await ask("Where can I get help paying rent?");

    await waitFor(() => {
      expect(askCalls(fetchMock)).toHaveLength(1);
    });
    expect(screen.queryByTestId("human-check")).not.toBeInTheDocument();
    const headers = askCalls(fetchMock)[0]?.[1]?.headers as Record<
      string,
      string
    >;
    expect(headers[HUMAN_PASS_HEADER]).toBeUndefined();
  });

  it("shows the check first, then sends the question with the pass", async () => {
    const render = vi.fn(
      (_el: HTMLElement, opts: { callback: (token: string) => void }) => {
        opts.callback("widget-token");
        return "widget-1";
      },
    );
    window.turnstile = { render, remove: vi.fn(), reset: vi.fn() };
    const fetchMock = mockFetch(true);
    vi.stubGlobal("fetch", fetchMock);
    renderWithLocale(<ChatPanel />);
    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some(([u]) =>
          String(u).includes("/api/v1/human/config"),
        ),
      ).toBe(true);
    });

    await ask("Where can I get help paying rent?");

    await waitFor(() => {
      expect(askCalls(fetchMock)).toHaveLength(1);
    });
    expect(render).toHaveBeenCalledWith(
      expect.any(HTMLElement),
      expect.objectContaining({ sitekey: SITE_KEY }),
    );
    const headers = askCalls(fetchMock)[0]?.[1]?.headers as Record<
      string,
      string
    >;
    expect(headers[HUMAN_PASS_HEADER]).toBe(PASS);
    await waitFor(() => {
      expect(screen.queryByTestId("human-check")).not.toBeInTheDocument();
    });
  });
});

describe("F-HUMAN pass store and config", () => {
  afterEach(() => {
    clearHumanPass();
    vi.unstubAllGlobals();
  });

  it("drops a pass that is about to expire", () => {
    const now = 1_000_000;
    setHumanPass("t", now / 1000 + 3600);
    expect(getHumanPass(now)).toBe("t");
    expect(getHumanPass(now + 3590 * 1000)).toBeNull();
  });

  it("treats a missing config route as disabled", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(new Response("", { status: 404 }))),
    );
    await expect(fetchHumanConfig("http://x")).resolves.toMatchObject({
      enabled: false,
    });
  });

  it("treats enabled without a site key as disabled", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(json({ enabled: true, site_key: "" }))),
    );
    await expect(fetchHumanConfig("http://x")).resolves.toMatchObject({
      enabled: false,
    });
  });
});

describe("F-HUMAN verify failures", () => {
  afterEach(() => {
    clearHumanPass();
    vi.unstubAllGlobals();
  });

  it("stores the pass when the backend says yes", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          json({ human_pass: PASS, expires_at: Date.now() / 1000 + 3600 }),
        ),
      ),
    );
    await expect(verifyHuman("http://x", "widget-token")).resolves.toBe(true);
    expect(getHumanPass()).toBe(PASS);
  });

  it("does not store a pass when the backend says no", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(json({}, 403))),
    );
    await expect(verifyHuman("http://x", "widget-token")).resolves.toBe(false);
    expect(getHumanPass()).toBeNull();
  });

  it.each<[string, unknown]>([
    ["no pass", {}],
    ["no expiry", { human_pass: PASS }],
    [
      "an expiry that is not a number",
      { human_pass: PASS, expires_at: "soon" },
    ],
  ])("does not store a pass when the reply has %s", async (_name, body) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(json(body))),
    );
    await expect(verifyHuman("http://x", "widget-token")).resolves.toBe(false);
    expect(getHumanPass()).toBeNull();
  });

  it("does not store a pass when the request itself fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new Error("offline"))),
    );
    await expect(verifyHuman("http://x", "widget-token")).resolves.toBe(false);
    expect(getHumanPass()).toBeNull();
  });

  it("treats a failing config request as disabled", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new Error("offline"))),
    );
    await expect(fetchHumanConfig("http://x")).resolves.toMatchObject({
      enabled: false,
    });
  });
});

type WidgetOptions = {
  sitekey: string;
  language: string;
  callback: (token: string) => void;
  "error-callback": () => void;
  "expired-callback": () => void;
};

/** Fake Cloudflare widget: remembers the callbacks the component registers. */
function installWidget() {
  const captured: { options?: WidgetOptions } = {};
  const render = vi.fn((_el: HTMLElement, options: WidgetOptions) => {
    captured.options = options;
    return "widget-1";
  });
  const remove = vi.fn();
  const reset = vi.fn();
  window.turnstile = { render, remove, reset };
  return { captured, render, remove, reset };
}

function widgetOptions(captured: { options?: WidgetOptions }): WidgetOptions {
  if (!captured.options) {
    throw new Error("The widget was not rendered");
  }
  return captured.options;
}

/** A fetch whose reply the test releases by hand. */
function deferredFetch() {
  let release: (response: Response) => void = () => undefined;
  const fetchMock = vi.fn(
    () =>
      new Promise<Response>((resolve) => {
        release = resolve;
      }),
  );
  return {
    fetchMock,
    reply: (response: Response) => {
      release(response);
    },
  };
}

describe("F-HUMAN widget", () => {
  afterEach(() => {
    cleanup();
    clearHumanPass();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    delete window.turnstile;
  });

  async function mountWidget() {
    const widget = installWidget();
    const onVerified = vi.fn();
    const view = renderWithLocale(
      <HumanCheck
        baseUrl="http://x"
        siteKey={SITE_KEY}
        onVerified={onVerified}
      />,
    );
    await waitFor(() => {
      expect(widget.render).toHaveBeenCalled();
    });
    return { ...widget, ...view, onVerified };
  }

  it("shows a message when the widget reports an error, and clears it on expiry", async () => {
    const { captured } = await mountWidget();

    act(() => {
      widgetOptions(captured)["error-callback"]();
    });
    expect(await screen.findByRole("alert")).toBeInTheDocument();

    act(() => {
      widgetOptions(captured)["expired-callback"]();
    });
    await waitFor(() => {
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });
  });

  it("resets the widget and says so when the backend rejects the token", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(json({}, 403))),
    );
    const { captured, reset, onVerified } = await mountWidget();

    act(() => {
      widgetOptions(captured).callback("widget-token");
    });

    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(reset).toHaveBeenCalledWith("widget-1");
    expect(onVerified).not.toHaveBeenCalled();
  });

  it("shows a checking message while verifying, then reports success", async () => {
    const { fetchMock, reply } = deferredFetch();
    vi.stubGlobal("fetch", fetchMock);
    const { captured, onVerified } = await mountWidget();

    act(() => {
      widgetOptions(captured).callback("widget-token");
    });
    expect(await screen.findByRole("status")).toBeInTheDocument();

    reply(json({ human_pass: PASS, expires_at: Date.now() / 1000 + 3600 }));
    await waitFor(() => {
      expect(onVerified).toHaveBeenCalledTimes(1);
    });
  });

  it("ignores a late reply after the widget is closed", async () => {
    const { fetchMock, reply } = deferredFetch();
    vi.stubGlobal("fetch", fetchMock);
    const { captured, remove, reset, onVerified, unmount } =
      await mountWidget();

    act(() => {
      widgetOptions(captured).callback("widget-token");
    });
    unmount();
    expect(remove).toHaveBeenCalledWith("widget-1");

    reply(json({}, 403));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(onVerified).not.toHaveBeenCalled();
    expect(reset).not.toHaveBeenCalled();
  });

  it("does not draw the widget if it is closed before Cloudflare is ready", async () => {
    const widget = installWidget();
    const { unmount } = renderWithLocale(
      <HumanCheck baseUrl="http://x" siteKey={SITE_KEY} onVerified={vi.fn()} />,
    );
    unmount();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(widget.render).not.toHaveBeenCalled();
  });
});

describe("F-HUMAN rejected pass", () => {
  afterEach(() => {
    cleanup();
    clearHumanPass();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    delete window.turnstile;
  });

  it("asks the visitor to check again when the backend refuses the pass", async () => {
    installWidget();
    setHumanPass(PASS, Date.now() / 1000 + 3600);
    const fetchMock = vi.fn<
      (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
    >((input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/v1/human/config")) {
        return Promise.resolve(
          json({ enabled: true, provider: "turnstile", site_key: SITE_KEY }),
        );
      }
      if (url.includes("/api/v1/ask/stream")) {
        return Promise.resolve(
          json({ error: "human_verification_required" }, 403),
        );
      }
      return Promise.resolve(json({ tags: [] }));
    });
    vi.stubGlobal("fetch", fetchMock);
    renderWithLocale(<ChatPanel />);
    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some(([u]) =>
          String(u).includes("/api/v1/human/config"),
        ),
      ).toBe(true);
    });
    await act(async () => {
      await Promise.resolve();
    });

    await ask("Where can I get help paying rent?");

    expect(await screen.findByTestId("human-check")).toBeInTheDocument();
    expect(getHumanPass()).toBeNull();
    expect(screen.getByLabelText(/question|pregunta/i)).toHaveValue(
      "Where can I get help paying rent?",
    );
  });
});

// Keep these last: the script loader remembers a finished load for the whole
// test file, so only the last test can leave it in a "loaded" state.
describe("F-HUMAN widget script loading", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    delete window.turnstile;
  });

  function lastTurnstileScript(): HTMLScriptElement {
    const scripts = document.head.querySelectorAll<HTMLScriptElement>(
      'script[src*="challenges.cloudflare.com"]',
    );
    const script = scripts[scripts.length - 1];
    if (!script) {
      throw new Error("The Turnstile script was not added to the page");
    }
    return script;
  }

  it("says the check is unavailable when Cloudflare's script fails to load", async () => {
    renderWithLocale(
      <HumanCheck baseUrl="http://x" siteKey={SITE_KEY} onVerified={vi.fn()} />,
    );
    const script = lastTurnstileScript();

    act(() => {
      script.onerror?.(new Event("error"));
    });

    expect(await screen.findByRole("alert")).toBeInTheDocument();
  });

  it("draws the widget once Cloudflare's script has loaded", async () => {
    renderWithLocale(
      <HumanCheck baseUrl="http://x" siteKey={SITE_KEY} onVerified={vi.fn()} />,
    );
    const script = lastTurnstileScript();
    const widget = installWidget();

    act(() => {
      script.onload?.(new Event("load"));
    });

    await waitFor(() => {
      expect(widget.render).toHaveBeenCalled();
    });
  });
});
