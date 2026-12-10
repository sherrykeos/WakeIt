import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import axios, { AxiosError, type AxiosInstance } from "axios";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createWakeIt, WakeItReadinessError } from "../../src/index";
import { attachWakeIt, type WakeItAxiosClient } from "../../src/axios/index";
import { createExperienceController } from "../../src/experience/controller";

async function startServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn !== undefined) await fn();
  }
});

describe("attachWakeIt validation", () => {
  it("validates axiosInstance, client, and options", () => {
    const client = createWakeIt({});
    const instance = axios.create();
    cleanups.push(() => Promise.resolve(client.dispose()));

    expect(() => attachWakeIt(null as unknown as AxiosInstance, client)).toThrow(/AxiosInstance/);
    expect(() => attachWakeIt(instance, {} as unknown as WakeItAxiosClient)).toThrow(/WakeIt/);
    expect(() =>
      attachWakeIt(instance, client, { unknown: true } as unknown as Record<string, unknown>),
    ).toThrow(/unknown/);
    expect(() => attachWakeIt(instance, client, { group: "" })).toThrow(/group/);
    expect(() => attachWakeIt(instance, client, { thresholdMs: -1 })).toThrow(/thresholdMs/);
    expect(() => attachWakeIt(instance, client, { experience: true as unknown as false })).toThrow(
      /experience/,
    );
    expect(() =>
      attachWakeIt(instance, client, { filter: "nope" as unknown as () => boolean }),
    ).toThrow(/filter/);
    expect(() =>
      attachWakeIt(instance, client, {
        readiness: { onFailure: "ignore" as unknown as "reject" },
      }),
    ).toThrow(/onFailure/);
  });
});

describe("wakeit/axios observation and integration", () => {
  it("monitors Axios requests without altering headers, body, response, or config keys", async () => {
    let seenMethod: string | undefined;
    let seenHeader: string | undefined;
    let seenBody = "";
    let release!: () => void;

    const srv = await startServer((req, res) => {
      seenMethod = req.method;
      seenHeader = req.headers["x-app-header"] as string | undefined;
      req.on("data", (chunk: Buffer) => {
        seenBody += chunk.toString();
      });
      req.on("end", () => {
        release = () => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end('{"ok":true}');
        };
      });
    });
    cleanups.push(srv.close);

    const client = createWakeIt({ thresholdMs: 20 });
    const api = axios.create({ baseURL: srv.url, proxy: false });
    const detach = attachWakeIt(api, client, { group: "api" });
    cleanups.push(() => Promise.resolve(detach()));
    cleanups.push(() => Promise.resolve(client.dispose()));

    const controller = createExperienceController(client, { minVisibleMs: 0 });
    const unsub = controller.subscribe(vi.fn());
    cleanups.push(() => Promise.resolve(unsub()));

    const reqPromise = api.post<{ ok: boolean }>(
      "/items",
      { name: "widget" },
      { headers: { "X-App-Header": "abc" } },
    );

    await new Promise((r) => setTimeout(r, 40));
    expect(client.getOperations()).toHaveLength(1);
    expect(client.getOperations()[0]).toMatchObject({
      group: "api",
      stage: "running",
      slowness: "slow",
      cancellable: false,
    });
    // UI Cancel is a silent no-op for Axios operations (ARCHITECTURE §9).
    client.cancel(client.getOperations()[0]!.id);
    expect(client.getOperations()[0]?.cancelRequested).toBe(false);
    expect(controller.getSnapshot().visible).toBe(true);

    release();
    const response = await reqPromise;
    await Promise.resolve();

    expect(response.status).toBe(200);
    expect(response.data).toEqual({ ok: true });
    expect(seenMethod).toBe("POST");
    expect(seenHeader).toBe("abc");
    expect(seenBody).toBe('{"name":"widget"}');
    expect(Object.keys(response.config).some((k) => k.includes("wakeit"))).toBe(false);
    expect(client.getOperations()).toHaveLength(0);
    expect(controller.getSnapshot().visible).toBe(false);
  });

  it("passes HTTP 5xx errors through unchanged, never retries, and does not affect readiness", async () => {
    let hits = 0;
    const srv = await startServer((_req, res) => {
      hits += 1;
      res.writeHead(500, { "content-type": "application/json" });
      res.end('{"error":"server"}');
    });
    cleanups.push(srv.close);

    const client = createWakeIt({ backend: { health: `${srv.url}/health` } });
    const api = axios.create({ baseURL: srv.url, proxy: false });
    const detach = attachWakeIt(api, client, { group: "api" });
    cleanups.push(() => Promise.resolve(detach()));
    cleanups.push(() => Promise.resolve(client.dispose()));

    let caught: unknown;
    try {
      await api.get("/fail");
    } catch (error) {
      caught = error;
    }

    expect(hits).toBe(1);
    expect(caught).toBeInstanceOf(AxiosError);
    expect((caught as AxiosError).response?.status).toBe(500);
    expect(client.getOperations()).toHaveLength(0);
    expect(client.getReadiness().status).toBe("unknown");
  });

  it("waits for readiness before dispatching and blocks request on readiness failure", async () => {
    let healthChecks = 0;
    let apiHits = 0;
    let healthy = false;

    const srv = await startServer((req, res) => {
      if (req.url === "/health") {
        healthChecks += 1;
        res.writeHead(healthy ? 200 : 503);
        res.end();
        return;
      }
      apiHits += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ok":true}');
    });
    cleanups.push(srv.close);

    const client = createWakeIt({
      backend: {
        health: `${srv.url}/health`,
        poll: { intervalMs: 15, maxAttempts: 2 },
      },
    });
    const api = axios.create({ baseURL: srv.url, proxy: false });
    const detach = attachWakeIt(api, client, { readiness: true });
    cleanups.push(() => Promise.resolve(detach()));
    cleanups.push(() => Promise.resolve(client.dispose()));

    // Failure case: readiness fails -> WakeItReadinessError, API request never sent
    await expect(api.get("/data")).rejects.toBeInstanceOf(WakeItReadinessError);
    expect(healthChecks).toBe(2);
    expect(apiHits).toBe(0);
    expect(client.getOperations()).toHaveLength(0);

    // Recovery case: readiness passes -> API request sent once
    healthy = true;
    const ok = await api.get<{ ok: boolean }>("/data");
    expect(ok.data).toEqual({ ok: true });
    expect(apiHits).toBe(1);
    expect(client.getOperations()).toHaveLength(0);
  });

  it("supports onFailure: proceed to send the Axios request once after bypassable failure", async () => {
    let apiHits = 0;
    const srv = await startServer((req, res) => {
      if (req.url === "/health") {
        res.writeHead(503);
        res.end();
        return;
      }
      apiHits += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"proceeded":true}');
    });
    cleanups.push(srv.close);

    const client = createWakeIt({
      backend: {
        health: `${srv.url}/health`,
        poll: { intervalMs: 10, maxAttempts: 1 },
      },
    });
    const api = axios.create({ baseURL: srv.url, proxy: false });
    const detach = attachWakeIt(api, client, { readiness: { onFailure: "proceed" } });
    cleanups.push(() => Promise.resolve(detach()));
    cleanups.push(() => Promise.resolve(client.dispose()));

    const res = await api.get<{ proceeded: boolean }>("/best-effort");
    expect(res.data).toEqual({ proceeded: true });
    expect(apiHits).toBe(1);
    expect(client.getOperations()).toHaveLength(0);
  });

  it("tracks concurrent out-of-order requests and respects filter", async () => {
    let releaseSlow!: () => void;
    const srv = await startServer((req, res) => {
      if (req.url === "/slow") {
        releaseSlow = () => {
          res.writeHead(200);
          res.end("slow-ok");
        };
        return;
      }
      res.writeHead(200);
      res.end("fast-ok");
    });
    cleanups.push(srv.close);

    const client = createWakeIt({});
    const api = axios.create({ baseURL: srv.url, proxy: false });
    const detach = attachWakeIt(api, client, {
      filter: (cfg) => cfg.url !== "/ignored",
    });
    cleanups.push(() => Promise.resolve(detach()));
    cleanups.push(() => Promise.resolve(client.dispose()));

    const slowPromise = api.get<string>("/slow");
    const fastPromise = api.get<string>("/fast");
    const ignoredPromise = api.get<string>("/ignored");

    expect((await ignoredPromise).data).toBe("fast-ok");
    expect((await fastPromise).data).toBe("fast-ok");
    // Only /slow remains tracked
    expect(client.getOperations()).toHaveLength(1);

    releaseSlow();
    expect((await slowPromise).data).toBe("slow-ok");
    expect(client.getOperations()).toHaveLength(0);
  });

  it("handles caller AbortSignal both before readiness completes and mid-flight", async () => {
    let apiHits = 0;
    let releaseSlow!: () => void;
    const srv = await startServer((req, res) => {
      if (req.url === "/health") return; // hangs
      apiHits += 1;
      releaseSlow = () => {
        res.writeHead(200);
        res.end("ok");
      };
    });
    cleanups.push(srv.close);

    // 1. Abort during readiness wait -> WakeItReadinessError("aborted"), zero API hits
    const client1 = createWakeIt({
      backend: { health: `${srv.url}/health`, poll: { intervalMs: 50, maxDurationMs: 5000 } },
    });
    const api1 = axios.create({ baseURL: srv.url, proxy: false });
    const detach1 = attachWakeIt(api1, client1, { readiness: true });
    cleanups.push(() => Promise.resolve(detach1()));
    cleanups.push(() => Promise.resolve(client1.dispose()));

    const ac1 = new AbortController();
    const p1 = api1.get("/never", { signal: ac1.signal });
    setTimeout(() => ac1.abort(), 20);
    await expect(p1).rejects.toMatchObject({ code: "aborted" });
    expect(apiHits).toBe(0);

    // 2. Abort mid-flight in monitoring mode -> Axios CanceledError, operation cleared
    const client2 = createWakeIt({});
    const api2 = axios.create({ baseURL: srv.url, proxy: false });
    const detach2 = attachWakeIt(api2, client2);
    cleanups.push(() => Promise.resolve(detach2()));
    cleanups.push(() => Promise.resolve(client2.dispose()));

    const ac2 = new AbortController();
    const p2 = api2.get("/slow", { signal: ac2.signal });
    await new Promise((r) => setTimeout(r, 20));
    expect(client2.getOperations()).toHaveLength(1);
    ac2.abort();
    await expect(p2).rejects.toMatchObject({ code: "ERR_CANCELED" });
    expect(client2.getOperations()).toHaveLength(0);
    releaseSlow?.();
  });

  it("restores pre-attach behavior and releases in-flight tracking bridges on detach", async () => {
    let release!: () => void;
    const srv = await startServer((req, res) => {
      if (req.url === "/hang") {
        release = () => {
          res.writeHead(200);
          res.end("done");
        };
        return;
      }
      res.writeHead(200);
      res.end("fast");
    });
    cleanups.push(srv.close);

    const client = createWakeIt({});
    const api = axios.create({ baseURL: srv.url, proxy: false });
    const detach = attachWakeIt(api, client);
    cleanups.push(() => Promise.resolve(client.dispose()));

    const inFlight = api.get<string>("/hang");
    await new Promise((r) => setTimeout(r, 20));
    expect(client.getOperations()).toHaveLength(1);

    detach();
    detach(); // idempotent
    await Promise.resolve();
    await Promise.resolve();
    expect(client.getOperations()).toHaveLength(0);

    release();
    expect((await inFlight).data).toBe("done");

    // Subsequent requests are completely untracked
    const second = await api.get<string>("/fast");
    expect(second.data).toBe("fast");
    expect(client.getOperations()).toHaveLength(0);
  });
});
