import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assembleClient } from "../../src/core/client";
import { createEngine } from "../../src/core/engine";
import { WakeItReadinessError } from "../../src/core/errors";
import type { FetchLike, WakeIt, WakeItConfig } from "../../src/core/types";
import {
  HIDDEN_EXPERIENCE_SNAPSHOT,
  createExperienceController,
} from "../../src/experience/controller";
import { selectCopy } from "../../src/experience/copy";
import { INITIAL_MACHINE_STATE, stepMachine } from "../../src/experience/reducer";
import { createOnline, hangingFetch, outcome, res } from "../helpers/readiness";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}

function setup(
  config: WakeItConfig = {
    backend: { health: "https://api.test/health", poll: { intervalMs: 100, maxAttempts: 1 } },
    thresholdMs: 1500,
    groups: { fast: { thresholdMs: 200 }, slow: { thresholdMs: 2000 } },
  },
  fetch: FetchLike = () => Promise.resolve(res(200)),
) {
  const online = createOnline();
  const engine = createEngine(config, { fetch, online: online.source, reportError: vi.fn() });
  const client = assembleClient(engine);
  return { engine, client, online };
}

const flush = async (): Promise<void> => {
  await vi.advanceTimersByTimeAsync(0);
};

describe("experience controller: thresholds and visibility", () => {
  it("stays hidden when an operation settles before its threshold", async () => {
    const { client } = setup();
    const controller = createExperienceController(client, { minVisibleMs: 400 });
    const listener = vi.fn();
    const unsub = controller.subscribe(listener);

    expect(controller.getSnapshot()).toBe(HIDDEN_EXPERIENCE_SNAPSHOT);

    const d = deferred();
    const op = client.execute(() => d.promise);
    await vi.advanceTimersByTimeAsync(1000);
    expect(controller.getSnapshot().visible).toBe(false);

    d.resolve();
    await op;
    await flush();

    expect(controller.getSnapshot().visible).toBe(false);
    expect(listener).not.toHaveBeenCalled();

    unsub();
    expect(vi.getTimerCount()).toBe(0);
    client.dispose();
  });

  it("opens after threshold, lingers for minVisibleMs to avoid flicker, and closes", async () => {
    const { client } = setup();
    const controller = createExperienceController(client, { minVisibleMs: 400 });
    const listener = vi.fn();
    const unsub = controller.subscribe(listener);

    const d = deferred();
    const op = client.execute(() => d.promise);

    await vi.advanceTimersByTimeAsync(1500);
    expect(controller.getSnapshot().visible).toBe(true);
    expect(controller.getSnapshot().phase).toBe("request-slow");
    expect(controller.getSnapshot().operations).toHaveLength(1);

    // Settle 100ms after opening -> 300ms remaining of 400ms minVisibleMs
    await vi.advanceTimersByTimeAsync(100);
    d.resolve();
    await op;
    await flush();

    expect(controller.getSnapshot().visible).toBe(true);
    expect(controller.getSnapshot().operations).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(299);
    expect(controller.getSnapshot().visible).toBe(true);

    await vi.advanceTimersByTimeAsync(1);
    expect(controller.getSnapshot().visible).toBe(false);
    expect(vi.getTimerCount()).toBe(0);

    unsub();
    client.dispose();
  });

  it("transitions from readiness-pending to request-slow when readiness succeeds before fn finishes", async () => {
    const gate = deferred<Response>();
    const { client } = setup(
      {
        backend: { health: "https://api.test/health", mayColdStart: true },
        thresholdMs: 500,
      },
      () => gate.promise,
    );
    const controller = createExperienceController(client, { minVisibleMs: 0 });
    const unsub = controller.subscribe(vi.fn());

    const body = deferred();
    const op = client.execute(() => body.promise, { readiness: true });

    await vi.advanceTimersByTimeAsync(500);
    expect(controller.getSnapshot().visible).toBe(true);
    expect(controller.getSnapshot().phase).toBe("readiness-pending");

    gate.resolve(res(200));
    await flush();

    expect(controller.getSnapshot().visible).toBe(true);
    expect(controller.getSnapshot().phase).toBe("request-slow");
    expect(controller.getSnapshot().readiness?.status).toBe("ready");

    body.resolve();
    await op;
    await flush();
    expect(controller.getSnapshot().visible).toBe(false);

    unsub();
    client.dispose();
  });
});

describe("experience controller: readiness failures, evidence copy, and graceful degradation", () => {
  it("enters readiness-failed on slow readiness rejection and clears on recovery", async () => {
    let healthy = false;
    const { client } = setup(
      {
        backend: {
          health: "https://api.test/health",
          poll: { intervalMs: 200, maxAttempts: 3 },
          mayColdStart: true,
        },
        thresholdMs: 100,
      },
      () => Promise.resolve(res(healthy ? 200 : 503)),
    );
    const controller = createExperienceController(client, { minVisibleMs: 0 });
    const unsub = controller.subscribe(vi.fn());

    const failure = outcome(client.execute(() => "never", { readiness: true }));
    await vi.advanceTimersByTimeAsync(100);
    expect(controller.getSnapshot().phase).toBe("readiness-pending");
    expect(controller.getSnapshot().mayColdStart).toBe(true);

    await vi.advanceTimersByTimeAsync(500);
    const err = await failure;
    expect(err).toBeInstanceOf(WakeItReadinessError);
    await flush();

    expect(controller.getSnapshot().visible).toBe(true);
    expect(controller.getSnapshot().phase).toBe("readiness-failed");
    expect(controller.getSnapshot().failureCode).toBe("not-ready");

    // Check again recovers and clears failed notice
    healthy = true;
    await controller.actions.checkBackend();
    await flush();
    expect(controller.getSnapshot().visible).toBe(false);

    unsub();
    client.dispose();
  });

  it("never creates failure notices for quiet failures, aborts, or onFailure: proceed", async () => {
    const { client } = setup(
      {
        backend: { health: "https://api.test/health", poll: { intervalMs: 50, maxAttempts: 1 } },
        thresholdMs: 500,
      },
      () => Promise.resolve(res(503)),
    );
    const controller = createExperienceController(client, { minVisibleMs: 0 });
    const unsub = controller.subscribe(vi.fn());

    // 1. Quiet readiness failure -> no failed UI
    await outcome(client.execute(() => "never", { readiness: true }));
    await flush();
    expect(controller.getSnapshot().visible).toBe(false);

    // 2. Slow abort -> no failed UI
    const slowAbort = new AbortController();
    const slowHang = setup(
      {
        backend: { health: "https://api.test/health", poll: { intervalMs: 50, maxAttempts: 1 } },
        thresholdMs: 50,
      },
      hangingFetch,
    );
    const slowCtrl = createExperienceController(slowHang.client, { minVisibleMs: 0 });
    const slowUnsub = slowCtrl.subscribe(vi.fn());
    const abortedOp = outcome(
      slowHang.client.execute(() => "never", { readiness: true, signal: slowAbort.signal }),
    );
    await vi.advanceTimersByTimeAsync(50);
    expect(slowCtrl.getSnapshot().visible).toBe(true);
    slowAbort.abort();
    await abortedOp;
    await flush();
    expect(slowCtrl.getSnapshot().visible).toBe(false);

    // 3. onFailure: "proceed" -> fn runs and settles without failure notice
    const proceedPromise = slowHang.client.execute(() => "bypassed", {
      readiness: { onFailure: "proceed" },
    });
    await vi.advanceTimersByTimeAsync(10_000);
    const proceedRes = await proceedPromise;
    expect(proceedRes).toBe("bypassed");
    await flush();
    expect(slowCtrl.getSnapshot().visible).toBe(false);

    unsub();
    slowUnsub();
    client.dispose();
    slowHang.client.dispose();
  });

  it("enforces evidence rules for cold-start and timeout copy", () => {
    const slowWithoutColdStart = selectCopy({
      phase: "request-slow",
      readiness: { backend: "default", status: "unknown", attempts: 0 },
      operations: [],
      mayColdStart: false,
      failureCode: undefined,
    });
    expect(slowWithoutColdStart.title.toLowerCase()).not.toMatch(
      /wake|sleep|cold|start|down|complete|finish/,
    );

    const pendingTimeout = selectCopy({
      phase: "readiness-pending",
      readiness: { backend: "default", status: "unreachable", reason: "timeout", attempts: 1 },
      operations: [],
      mayColdStart: false,
      failureCode: undefined,
    });
    expect(pendingTimeout.title.toLowerCase()).not.toMatch(
      /can't reach|unreachable|down|wake|sleep/,
    );

    const pendingColdStart = selectCopy({
      phase: "readiness-pending",
      readiness: { backend: "default", status: "not-ready", reason: "rejected", attempts: 1 },
      operations: [],
      mayColdStart: true,
      failureCode: undefined,
    });
    expect(pendingColdStart.title).toContain("starting up");

    const failedTimeout = selectCopy({
      phase: "readiness-failed",
      readiness: { backend: "default", status: "unreachable", reason: "timeout", attempts: 2 },
      operations: [],
      mayColdStart: true,
      failureCode: "timeout",
    });
    expect(failedTimeout.title.toLowerCase()).not.toMatch(/can't reach|unreachable|down/);
  });

  it("degrades gracefully when the internal channel is absent", async () => {
    const { client } = setup(
      {
        backend: { health: "https://api.test/health", poll: { intervalMs: 100, maxAttempts: 2 } },
        thresholdMs: 50,
      },
      () => Promise.resolve(res(503)),
    );
    // Copying properties drops the non-enumerable symbol channel.
    const foreignCopy: WakeIt = { ...client };
    const controller = createExperienceController(foreignCopy, { minVisibleMs: 0 });
    const unsub = controller.subscribe(vi.fn());

    const p = outcome(foreignCopy.execute(() => "never", { readiness: true }));
    await vi.advanceTimersByTimeAsync(50);
    expect(controller.getSnapshot().visible).toBe(true);

    await vi.advanceTimersByTimeAsync(100);
    await p;
    await flush();
    // Without the channel, readiness-failed is omitted and the UI hides cleanly.
    expect(controller.getSnapshot().visible).toBe(false);

    unsub();
    client.dispose();
  });
});

describe("experience controller: multiple operations, dismissal, and cancellation", () => {
  it("coordinates multiple groups/thresholds and stays open while any visible operation remains", async () => {
    const { client } = setup();
    const controller = createExperienceController(client, { minVisibleMs: 0 });
    const unsub = controller.subscribe(vi.fn());

    const dFast = deferred();
    const dSlow = deferred();
    const pFast = client.execute(() => dFast.promise, { group: "fast" });
    const pSlow = client.execute(() => dSlow.promise, { group: "slow" });

    await vi.advanceTimersByTimeAsync(200);
    expect(controller.getSnapshot().operations.map((o) => o.group)).toEqual(["fast"]);

    await vi.advanceTimersByTimeAsync(1800);
    expect(controller.getSnapshot().operations.map((o) => o.group)).toEqual(["fast", "slow"]);

    // Finishing fast does not hide slow
    dFast.resolve();
    await pFast;
    await flush();
    expect(controller.getSnapshot().visible).toBe(true);
    expect(controller.getSnapshot().operations.map((o) => o.group)).toEqual(["slow"]);

    dSlow.resolve();
    await pSlow;
    await flush();
    expect(controller.getSnapshot().visible).toBe(false);

    unsub();
    client.dispose();
  });

  it("holds readiness-failed notice while another visible operation is still running", async () => {
    const { client } = setup(
      {
        backend: { health: "https://api.test/health", poll: { intervalMs: 200, maxAttempts: 2 } },
        thresholdMs: 50,
      },
      () => Promise.resolve(res(503)),
    );
    const controller = createExperienceController(client, { minVisibleMs: 0 });
    const unsub = controller.subscribe(vi.fn());

    const running = deferred();
    const pRunning = client.execute(() => running.promise);
    const pFailing = outcome(client.execute(() => "never", { readiness: true }));

    await vi.advanceTimersByTimeAsync(50);
    expect(controller.getSnapshot().operations).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(200);
    await pFailing;
    await flush();
    // Still showing the running op rather than switching prematurely to failed
    expect(controller.getSnapshot().phase).toBe("request-slow");
    expect(controller.getSnapshot().operations).toHaveLength(1);

    running.resolve();
    await pRunning;
    await flush();
    expect(controller.getSnapshot().phase).toBe("readiness-failed");

    unsub();
    client.dispose();
  });

  it("dismisses without cancelling and allows later operations to open normally", async () => {
    const { client } = setup({ thresholdMs: 50 });
    const controller = createExperienceController(client, { minVisibleMs: 0 });
    const unsub = controller.subscribe(vi.fn());

    let aborted = false;
    const d1 = deferred();
    const p1 = client.execute(
      ({ signal }) => {
        signal.addEventListener("abort", () => {
          aborted = true;
        });
        return d1.promise;
      },
      { cancellable: true },
    );

    await vi.advanceTimersByTimeAsync(50);
    expect(controller.getSnapshot().visible).toBe(true);

    controller.actions.dismiss();
    expect(controller.getSnapshot().visible).toBe(false);
    expect(aborted).toBe(false);

    // Later operation still opens
    const d2 = deferred();
    const p2 = client.execute(() => d2.promise);
    await vi.advanceTimersByTimeAsync(50);
    expect(controller.getSnapshot().visible).toBe(true);
    expect(controller.getSnapshot().operations.map((o) => o.id)).toEqual(["op-2"]);

    d1.resolve();
    d2.resolve();
    await Promise.all([p1, p2]);
    await flush();
    expect(controller.getSnapshot().visible).toBe(false);

    unsub();
    client.dispose();
  });

  it("cleans up timers and subscriptions on unsubscribe and disposal", async () => {
    const { client, engine } = setup({ thresholdMs: 50 });
    const controller = createExperienceController(client, { minVisibleMs: 500 });
    const unsub = controller.subscribe(vi.fn());

    const d = deferred();
    const p = client.execute(() => d.promise);
    await vi.advanceTimersByTimeAsync(50);
    await vi.advanceTimersByTimeAsync(50);
    d.resolve();
    await p;
    await flush();

    // Currently lingering with a 450ms timer
    expect(controller.getSnapshot().visible).toBe(true);
    expect(vi.getTimerCount()).toBe(1);

    unsub();
    expect(vi.getTimerCount()).toBe(0);
    expect(engine.store.subscriberCount()).toBe(0);
    expect(controller.getSnapshot()).toBe(HIDDEN_EXPERIENCE_SNAPSHOT);

    client.dispose();
  });

  it("ignores MIN_VISIBLE_ELAPSED outside lingering in the pure reducer", () => {
    const t = stepMachine(INITIAL_MACHINE_STATE, {
      type: "MIN_VISIBLE_ELAPSED",
      now: 1000,
      minVisibleMs: 400,
    });
    expect(t.state).toBe(INITIAL_MACHINE_STATE);
    expect(t.effects).toEqual([]);
  });
});
