import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { assembleClient } from "../../src/core/client";
import { createEngine } from "../../src/core/engine";
import { WakeItConfigError } from "../../src/core/errors";
import type { FetchLike, WakeItConfig } from "../../src/core/types";
import {
  WakeItProvider,
  useOperation,
  useOperations,
  useReadiness,
  useWakeIt,
} from "../../src/react/index";
import { createOnline, res } from "../helpers/readiness";

afterEach(() => {
  vi.restoreAllMocks();
});

function setup(
  config: WakeItConfig = { backend: { health: "https://api.test/health" } },
  fetch: FetchLike = vi.fn<FetchLike>(() => Promise.resolve(res(200))),
) {
  const online = createOnline();
  const engine = createEngine(config, { fetch, online: online.source, reportError: vi.fn() });
  const client = assembleClient(engine);
  return { engine, client, fetch };
}

describe("SSR safety (Node environment)", () => {
  it("imports wakeit/react in Node without browser globals", () => {
    expect(typeof (globalThis as Record<string, unknown>)["window"]).toBe("undefined");
    expect(typeof (globalThis as Record<string, unknown>)["document"]).toBe("undefined");
  });

  it("renders constant empty/unknown server snapshots without touching network or timers", () => {
    const timeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const { client, fetch } = setup();

    function App() {
      const api = useWakeIt();
      const readiness = useReadiness();
      const operations = useOperations();
      const op = useOperation("op-1");
      return createElement(
        "div",
        null,
        `${typeof api.execute}:${readiness.backend}:${readiness.status}:${readiness.attempts}:${operations.length}:${op?.id ?? "none"}`,
      );
    }

    const html = renderToString(createElement(WakeItProvider, { client }, createElement(App)));

    expect(html).toBe("<div>function:default:unknown:0:0:none</div>");
    expect(fetch).not.toHaveBeenCalled();
    expect(timeoutSpy).not.toHaveBeenCalled();
    client.dispose();
  });

  it("never leaks live readiness or in-flight operations from a shared server client", async () => {
    const { client } = setup();
    await client.ensureReady();
    expect(client.getReadiness().status).toBe("ready");

    let resolvePending!: () => void;
    const pending = client.execute(
      () =>
        new Promise<void>((resolve) => {
          resolvePending = resolve;
        }),
    );
    expect(client.getOperations()).toHaveLength(1);

    function View() {
      const readiness = useReadiness();
      const operations = useOperations();
      const first = useOperation("op-1");
      return createElement(
        "span",
        null,
        `${readiness.status}:${readiness.attempts}:${operations.length}:${first?.id ?? "none"}`,
      );
    }

    const html = renderToString(createElement(WakeItProvider, { client }, createElement(View)));
    expect(html).toBe("<span>unknown:0:0:none</span>");

    resolvePending();
    await pending;
    client.dispose();
  });

  it("validates backend selection during SSR consistently with client rendering", () => {
    const { client } = setup({
      backends: { auth: { health: "https://auth.test/health" } },
    });

    function BadBackend() {
      useReadiness();
      return null;
    }

    expect(() =>
      renderToString(createElement(WakeItProvider, { client }, createElement(BadBackend))),
    ).toThrow(WakeItConfigError);
    client.dispose();
  });

  it("throws when a hook renders outside WakeItProvider during SSR", () => {
    function Missing() {
      useOperations();
      return null;
    }

    expect(() => renderToString(createElement(Missing))).toThrow(/WakeItProvider/);
  });
});
