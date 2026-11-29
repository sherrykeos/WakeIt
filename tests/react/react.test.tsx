import { act, render, screen } from "@testing-library/react";
import { StrictMode, startTransition, useState } from "react";
import { hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { assembleClient } from "../../src/core/client";
import { createEngine } from "../../src/core/engine";
import { WakeItConfigError } from "../../src/core/errors";
import type {
  FetchLike,
  OperationSnapshot,
  ReadinessSnapshot,
  WakeIt,
  WakeItConfig,
} from "../../src/core/types";
import {
  WakeItProvider,
  useOperation,
  useOperations,
  useReadiness,
  useWakeIt,
} from "../../src/react/index";
import { createOnline, res } from "../helpers/readiness";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const flushMicrotasks = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
};

function setup(
  config: WakeItConfig = {
    backend: { health: "https://api.test/health", poll: { intervalMs: 100 } },
    thresholdMs: 200,
  },
  fetch: FetchLike = () => Promise.resolve(res(200)),
) {
  const online = createOnline();
  const reportError = vi.fn();
  const engine = createEngine(config, { fetch, online: online.source, reportError });
  const client = assembleClient(engine);
  return { engine, client, online, reportError };
}

function spyClient(client: WakeIt) {
  const dispose = vi.fn(client.dispose);
  const subscribe = vi.fn(client.subscribe);
  const proxy: WakeIt = { ...client, dispose, subscribe };
  return { proxy, dispose, subscribe };
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}

describe("WakeItProvider and ownership", () => {
  it("provides the client and never disposes it on unmount", () => {
    const { client, engine } = setup();
    const { proxy, dispose } = spyClient(client);

    function Consumer() {
      const api = useWakeIt();
      expect(api).toBe(proxy);
      return <p>mounted</p>;
    }

    const view = render(
      <WakeItProvider client={proxy}>
        <Consumer />
      </WakeItProvider>,
    );
    expect(screen.getByText("mounted")).toBeTruthy();

    view.unmount();
    expect(dispose).not.toHaveBeenCalled();
    expect(engine.isDisposed()).toBe(false);
    client.dispose();
  });

  it("switches subscriptions when the client prop changes without disposing the previous client", async () => {
    const a = setup({ backend: { health: "https://a.test/health" } });
    const b = setup({ backend: { health: "https://b.test/health" } });
    const spyA = spyClient(a.client);
    await b.client.ensureReady();

    function Status() {
      const readiness = useReadiness();
      return <p data-testid="status">{readiness.status}</p>;
    }

    const view = render(
      <WakeItProvider client={spyA.proxy} experience={false}>
        <Status />
      </WakeItProvider>,
    );
    expect(screen.getByTestId("status").textContent).toBe("unknown");
    expect(a.engine.store.subscriberCount()).toBe(1);
    expect(b.engine.store.subscriberCount()).toBe(0);

    view.rerender(
      <WakeItProvider client={b.client} experience={false}>
        <Status />
      </WakeItProvider>,
    );
    expect(screen.getByTestId("status").textContent).toBe("ready");
    expect(spyA.dispose).not.toHaveBeenCalled();
    expect(a.engine.isDisposed()).toBe(false);
    expect(a.engine.store.subscriberCount()).toBe(0);
    expect(b.engine.store.subscriberCount()).toBe(1);

    view.unmount();
    expect(b.engine.store.subscriberCount()).toBe(0);
    a.client.dispose();
    b.client.dispose();
  });

  it("throws when a hook is used outside WakeItProvider", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    function MissingWakeIt() {
      useWakeIt();
      return null;
    }
    function MissingReadiness() {
      useReadiness();
      return null;
    }
    function MissingOperations() {
      useOperations();
      return null;
    }
    function MissingOperation() {
      useOperation("op-1");
      return null;
    }

    expect(() => render(<MissingWakeIt />)).toThrow(/WakeItProvider/);
    expect(() => render(<MissingReadiness />)).toThrow(/WakeItProvider/);
    expect(() => render(<MissingOperations />)).toThrow(/WakeItProvider/);
    expect(() => render(<MissingOperation />)).toThrow(/WakeItProvider/);
    errorSpy.mockRestore();
  });

  it("throws when WakeItProvider receives an invalid client", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(() =>
      render(
        <WakeItProvider client={null as unknown as WakeIt}>
          <span>child</span>
        </WakeItProvider>,
      ),
    ).toThrow(/WakeItProvider/);
    errorSpy.mockRestore();
  });

  it("supports nested providers and multiple independent clients", async () => {
    const outer = setup({ backend: { health: "https://outer.test/health" } });
    const inner = setup({ backend: { health: "https://inner.test/health" } });
    await outer.client.ensureReady();

    let outerRenders = 0;
    let innerRenders = 0;

    function OuterView() {
      outerRenders += 1;
      const readiness = useReadiness();
      return <span data-testid="outer">{readiness.status}</span>;
    }

    function InnerView() {
      innerRenders += 1;
      const readiness = useReadiness();
      return <span data-testid="inner">{readiness.status}</span>;
    }

    const view = render(
      <WakeItProvider client={outer.client}>
        <OuterView />
        <WakeItProvider client={inner.client}>
          <InnerView />
        </WakeItProvider>
      </WakeItProvider>,
    );

    expect(screen.getByTestId("outer").textContent).toBe("ready");
    expect(screen.getByTestId("inner").textContent).toBe("unknown");
    const outerBefore = outerRenders;
    const innerBefore = innerRenders;

    await act(async () => {
      await inner.client.ensureReady();
      await flushMicrotasks();
    });

    expect(screen.getByTestId("inner").textContent).toBe("ready");
    expect(innerRenders).toBeGreaterThan(innerBefore);
    expect(outerRenders).toBe(outerBefore);

    view.unmount();
    outer.client.dispose();
    inner.client.dispose();
  });
});

describe("useReadiness", () => {
  it("reflects readiness transitions including TTL expiry", async () => {
    vi.useFakeTimers();
    const gate = deferred<Response>();
    const { client } = setup(
      { backend: { health: "https://api.test/health", readyTtlMs: 500 } },
      () => gate.promise,
    );

    function ReadinessView() {
      const r = useReadiness();
      return <p data-testid="r">{`${r.status}:${r.reason ?? "none"}:${r.attempts}`}</p>;
    }

    const view = render(
      <WakeItProvider client={client}>
        <ReadinessView />
      </WakeItProvider>,
    );
    expect(screen.getByTestId("r").textContent).toBe("unknown:none:0");

    let readyPromise!: Promise<void>;
    await act(async () => {
      readyPromise = client.ensureReady();
      await flushMicrotasks();
    });
    expect(screen.getByTestId("r").textContent).toBe("checking:none:0");

    await act(async () => {
      gate.resolve(res(200));
      await readyPromise;
      await flushMicrotasks();
    });
    expect(screen.getByTestId("r").textContent).toBe("ready:none:1");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
      await flushMicrotasks();
    });
    expect(screen.getByTestId("r").textContent).toBe("unknown:expired:1");

    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
    client.dispose();
  });

  it("does not re-render when unrelated operations or other backends change", async () => {
    const { client } = setup({
      backends: {
        auth: { health: "https://auth.test/health" },
        api: { health: "https://api.test/health" },
      },
    });

    let authRenders = 0;
    function AuthReadiness() {
      authRenders += 1;
      const r = useReadiness("auth");
      return <span data-testid="auth">{r.status}</span>;
    }

    const view = render(
      <WakeItProvider client={client}>
        <AuthReadiness />
      </WakeItProvider>,
    );
    const baseline = authRenders;

    const op = deferred();
    let opPromise!: Promise<void>;
    await act(async () => {
      await client.ensureReady({ backend: "api" });
      opPromise = client.execute(() => op.promise);
      await flushMicrotasks();
    });
    expect(authRenders).toBe(baseline);

    await act(async () => {
      op.resolve();
      await opPromise;
      await flushMicrotasks();
    });
    expect(authRenders).toBe(baseline);

    view.unmount();
    client.dispose();
  });

  it("throws WakeItConfigError for unknown backends", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { client } = setup();
    function Bad() {
      useReadiness("missing");
      return null;
    }

    expect(() =>
      render(
        <WakeItProvider client={client}>
          <Bad />
        </WakeItProvider>,
      ),
    ).toThrow(WakeItConfigError);
    errorSpy.mockRestore();
    client.dispose();
  });
});

describe("useOperations, useOperation, and cancellation", () => {
  it("tracks operations, slowness transitions, cancellation, and settlement", async () => {
    vi.useFakeTimers();
    const { client } = setup();

    let opsRenders = 0;
    let firstOpRenders = 0;
    let secondOpRenders = 0;
    let capturedOps: readonly OperationSnapshot[] = [];

    function OperationsPanel() {
      opsRenders += 1;
      const operations = useOperations();
      capturedOps = operations;
      const { cancel } = useWakeIt();
      return (
        <div>
          <span data-testid="count">{operations.length}</span>
          {operations.map((op) => (
            <button key={op.id} onClick={() => cancel(op.id)} data-testid={`cancel-${op.id}`}>
              {`${op.id}:${op.slowness}:${String(op.cancelRequested)}`}
            </button>
          ))}
        </div>
      );
    }

    function SingleOp({ id, testId }: { id: string; testId: string }) {
      if (id === "op-1") firstOpRenders += 1;
      else secondOpRenders += 1;
      const op = useOperation(id);
      return (
        <span data-testid={testId}>
          {op ? `${op.id}:${op.slowness}:${String(op.cancelRequested)}` : "none"}
        </span>
      );
    }

    const view = render(
      <WakeItProvider client={client} experience={false}>
        <OperationsPanel />
        <SingleOp id="op-1" testId="one" />
        <SingleOp id="op-2" testId="two" />
      </WakeItProvider>,
    );

    expect(screen.getByTestId("count").textContent).toBe("0");
    expect(screen.getByTestId("one").textContent).toBe("none");
    expect(screen.getByTestId("two").textContent).toBe("none");

    const d1 = deferred();
    const d2 = deferred();
    let p1!: Promise<void>;
    let p2!: Promise<void>;
    let op1Signal!: AbortSignal;

    await act(async () => {
      p1 = client.execute(
        ({ signal }) => {
          op1Signal = signal;
          return d1.promise;
        },
        { cancellable: true, thresholdMs: 100 },
      );
      await flushMicrotasks();
    });

    expect(screen.getByTestId("count").textContent).toBe("1");
    expect(screen.getByTestId("one").textContent).toBe("op-1:quiet:false");
    expect(screen.getByTestId("two").textContent).toBe("none");

    const oneBeforeOp2 = firstOpRenders;
    const twoBeforeOp2 = secondOpRenders;
    await act(async () => {
      p2 = client.execute(() => d2.promise, { thresholdMs: 500 });
      await flushMicrotasks();
    });

    expect(screen.getByTestId("count").textContent).toBe("2");
    expect(screen.getByTestId("two").textContent).toBe("op-2:quiet:false");
    expect(secondOpRenders).toBeGreaterThan(twoBeforeOp2);
    // Unrelated op-2 starting must not re-render useOperation("op-1").
    expect(firstOpRenders).toBe(oneBeforeOp2);

    // Advance past op-1's 100ms threshold (not op-2's 500ms).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
      await flushMicrotasks();
    });
    expect(screen.getByTestId("one").textContent).toBe("op-1:slow:false");
    expect(screen.getByTestId("two").textContent).toBe("op-2:quiet:false");

    // Cancel op-1 through the hook action.
    await act(async () => {
      screen.getByTestId("cancel-op-1").click();
      await flushMicrotasks();
    });
    expect(op1Signal.aborted).toBe(true);
    expect(screen.getByTestId("one").textContent).toBe("op-1:slow:true");

    // Settle op-1; op-2 remains.
    await act(async () => {
      d1.resolve();
      await p1;
      await flushMicrotasks();
    });
    expect(screen.getByTestId("one").textContent).toBe("none");
    expect(screen.getByTestId("count").textContent).toBe("1");
    expect(capturedOps.map((o) => o.id)).toEqual(["op-2"]);

    // Unrelated readiness updates must not re-render useOperations.
    const opsBeforeReadiness = opsRenders;
    await act(async () => {
      await client.ensureReady();
      await flushMicrotasks();
    });
    expect(opsRenders).toBe(opsBeforeReadiness);

    await act(async () => {
      d2.resolve();
      await p2;
      await flushMicrotasks();
    });
    expect(screen.getByTestId("count").textContent).toBe("0");

    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
    client.dispose();
  });
});

describe("Strict Mode, concurrent rendering, globals, hydration, and leak checks", () => {
  it("handles React StrictMode without duplicate subscriptions or leaks", async () => {
    const { client, engine } = setup();
    const { proxy, subscribe } = spyClient(client);

    function View() {
      const readiness = useReadiness();
      const operations = useOperations();
      return <p data-testid="strict">{`${readiness.status}:${operations.length}`}</p>;
    }

    const view = render(
      <StrictMode>
        <WakeItProvider client={proxy} experience={false}>
          <View />
        </WakeItProvider>
      </StrictMode>,
    );

    expect(screen.getByTestId("strict").textContent).toBe("unknown:0");
    // Two hooks active, cleaned up symmetrically in StrictMode -> exactly 2 active listeners.
    expect(engine.store.subscriberCount()).toBe(2);

    await act(async () => {
      await client.ensureReady();
      await flushMicrotasks();
    });
    expect(screen.getByTestId("strict").textContent).toBe("ready:0");

    view.unmount();
    expect(engine.store.subscriberCount()).toBe(0);
    expect(subscribe).toHaveBeenCalled();
    client.dispose();
  });

  it("does not re-subscribe when parent re-renders with stable client", () => {
    const { client, engine } = setup();
    const { proxy, subscribe } = spyClient(client);

    function Child({ label }: { label: string }) {
      const readiness = useReadiness();
      const operations = useOperations();
      const op = useOperation("op-1");
      return <p>{`${label}:${readiness.status}:${operations.length}:${op?.id ?? "none"}`}</p>;
    }

    function Parent() {
      const [tick, setTick] = useState(0);
      return (
        <WakeItProvider client={proxy} experience={false}>
          <Child label={String(tick)} />
          <button onClick={() => setTick((t) => t + 1)}>bump</button>
        </WakeItProvider>
      );
    }

    const view = render(<Parent />);
    const initialCalls = subscribe.mock.calls.length;
    expect(engine.store.subscriberCount()).toBe(3);

    act(() => {
      screen.getByText("bump").click();
      screen.getByText("bump").click();
    });

    expect(subscribe).toHaveBeenCalledTimes(initialCalls);
    expect(engine.store.subscriberCount()).toBe(3);

    view.unmount();
    expect(engine.store.subscriberCount()).toBe(0);
    client.dispose();
  });

  it("works cleanly with React concurrent transitions", async () => {
    const { client } = setup();

    function View() {
      const [backend, setBackend] = useState<string | undefined>(undefined);
      const readiness = useReadiness(backend);
      return (
        <div>
          <span data-testid="tr">{`${readiness.backend}:${readiness.status}`}</span>
          <button onClick={() => startTransition(() => setBackend("default"))}>switch</button>
        </div>
      );
    }

    const view = render(
      <WakeItProvider client={client}>
        <View />
      </WakeItProvider>,
    );

    await act(async () => {
      await client.ensureReady();
      screen.getByText("switch").click();
      await flushMicrotasks();
    });

    expect(screen.getByTestId("tr").textContent).toBe("default:ready");
    view.unmount();
    client.dispose();
  });

  it("does not access browser globals or timers while rendering provider or hooks", () => {
    const { client } = setup();
    const winSpy = vi.spyOn(window, "addEventListener");
    const docSpy = vi.spyOn(document, "addEventListener");
    const timeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    function View() {
      const api = useWakeIt();
      const readiness = useReadiness();
      const operations = useOperations();
      const op = useOperation("op-1");
      return (
        <span>{`${typeof api.execute}:${readiness.status}:${operations.length}:${op?.id ?? "none"}`}</span>
      );
    }

    const view = render(
      <WakeItProvider client={client}>
        <View />
      </WakeItProvider>,
    );

    expect(winSpy).not.toHaveBeenCalled();
    expect(docSpy).not.toHaveBeenCalled();
    expect(timeoutSpy).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();

    view.unmount();
    client.dispose();
    vi.unstubAllGlobals();
  });

  it("hydrates without mismatch warnings even when the shared client is already busy", async () => {
    const { client } = setup();
    await client.ensureReady();
    const pending = deferred();
    const running = client.execute(() => pending.promise);

    function View() {
      const readiness = useReadiness();
      const operations = useOperations();
      return <span data-testid="hydrated">{`${readiness.status}:${operations.length}`}</span>;
    }

    const element = (
      <WakeItProvider client={client}>
        <View />
      </WakeItProvider>
    );

    const html = renderToString(element);
    expect(html).toContain("unknown:0");

    const container = document.createElement("div");
    container.innerHTML = html;
    document.body.appendChild(container);

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    let root!: ReturnType<typeof hydrateRoot>;
    await act(async () => {
      root = hydrateRoot(container, element);
      await flushMicrotasks();
    });

    expect(errorSpy).not.toHaveBeenCalled();
    expect(container.textContent).toBe("ready:1");

    await act(async () => {
      pending.resolve();
      await running;
      await flushMicrotasks();
    });
    expect(container.textContent).toBe("ready:0");

    act(() => {
      root.unmount();
    });
    container.remove();
    errorSpy.mockRestore();
    client.dispose();
  });

  it("leaves zero subscriptions or timers after repeated mount/unmount and operation churn", async () => {
    vi.useFakeTimers();
    const { client, engine } = setup();

    function View() {
      const readiness: ReadinessSnapshot = useReadiness();
      const operations = useOperations();
      return <p>{`${readiness.status}:${operations.length}`}</p>;
    }

    for (let i = 0; i < 20; i++) {
      const view = render(
        <WakeItProvider client={client}>
          <View />
        </WakeItProvider>,
      );
      await act(async () => {
        await client.execute(() => i);
        await flushMicrotasks();
      });
      view.unmount();
    }

    expect(engine.store.subscriberCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    client.dispose();
  });
});
