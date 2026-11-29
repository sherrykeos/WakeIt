import { afterEach, describe, expect, it, vi } from "vitest";
import { createWakeIt, WakeItConfigError } from "../../src/index";
import { createExperienceController } from "../../src/experience/controller";
import { assembleClient } from "../../src/core/client";
import { createEngine } from "../../src/core/engine";
import { createOnline, res } from "../helpers/readiness";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("hardening: security, multi-backend recovery, and 1,000-op scale", () => {
  it("rejects CR/LF/NUL characters in header values without echoing secrets", () => {
    let caught: unknown;
    try {
      createWakeIt({
        backend: {
          health: {
            url: "https://api.example.com/health",
            headers: { Authorization: "Bearer secret\r\nX-Injected: evil" },
          },
        },
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(WakeItConfigError);
    expect((caught as Error).message).not.toContain("secret");
    expect((caught as Error).message).not.toContain("X-Injected");
  });

  it("clears a prior backend failure notice if that backend recovered while another backend was showing", async () => {
    vi.useFakeTimers();
    let authHealthy = false;
    const online = createOnline();
    const engine = createEngine(
      {
        backends: {
          auth: { health: "https://auth.test/health", poll: { intervalMs: 100, maxAttempts: 2 } },
          api: { health: "https://api.test/health", poll: { intervalMs: 50, maxAttempts: 1 } },
        },
        thresholdMs: 50,
      },
      {
        fetch: (url) => {
          if (url.includes("auth.test")) return Promise.resolve(res(authHealthy ? 200 : 503));
          return Promise.resolve(res(200));
        },
        online: online.source,
        reportError: vi.fn(),
      },
    );
    const client = assembleClient(engine);
    const controller = createExperienceController(client, { minVisibleMs: 0 });
    const unsub = controller.subscribe(vi.fn());

    // 1. Slow auth readiness fails -> enters failed phase for auth
    const authFail = client
      .execute(() => "never", { readiness: { backend: "auth" } })
      .catch(() => "err");
    await vi.advanceTimersByTimeAsync(50);
    await vi.advanceTimersByTimeAsync(100);
    await authFail;
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.getSnapshot().phase).toBe("readiness-failed");

    // 2. While in failed state, another operation on `api` opens the UI
    let resolveApi!: () => void;
    const apiOp = client.execute(
      () =>
        new Promise<void>((r) => {
          resolveApi = r;
        }),
      { readiness: { backend: "api" } },
    );
    await vi.advanceTimersByTimeAsync(50);
    expect(controller.getSnapshot().phase).toBe("request-slow");

    // 3. Meanwhile `auth` recovers to ready
    authHealthy = true;
    await client.ensureReady({ backend: "auth" });

    // 4. `api` operation finishes -> stale `auth` failure must not reappear
    resolveApi();
    await apiOp;
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.getSnapshot().visible).toBe(false);

    unsub();
    client.dispose();
  });

  it("handles 1,000 concurrent operations with coalesced notifications and bounded cleanup", async () => {
    const client = createWakeIt({ thresholdMs: 60_000 });
    const notifications = vi.fn();
    const unsub = client.subscribe(notifications);

    const resolvers: Array<() => void> = [];
    const started = performance.now();

    const promises = Array.from({ length: 1000 }, (_v, i) =>
      client.execute(
        () =>
          new Promise<number>((resolve) => {
            resolvers.push(() => resolve(i));
          }),
        { group: `g-${i % 5}` },
      ),
    );

    expect(client.getOperations()).toHaveLength(1000);
    await Promise.resolve();
    // 1,000 synchronous registrations coalesce into 1 notification
    expect(notifications).toHaveBeenCalledTimes(1);

    for (const resolve of resolvers) resolve();
    const results = await Promise.all(promises);
    expect(results).toHaveLength(1000);

    await Promise.resolve();
    const elapsedMs = performance.now() - started;

    expect(client.getOperations()).toHaveLength(0);
    // Settling all 1,000 in one synchronous loop also coalesces to 1 notification
    expect(notifications).toHaveBeenCalledTimes(2);
    expect(elapsedMs).toBeLessThan(2000);

    unsub();
    client.dispose();
  });
});
