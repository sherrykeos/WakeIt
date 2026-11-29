import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createWakeIt, WakeItReadinessError } from "../../src/index";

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
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn !== undefined) await fn();
  }
});

describe("real HTTP server readiness and execution integration", () => {
  it("recovers from 503 to 200 and executes fn once", async () => {
    let probes = 0;
    let sawAuthHeader: string | undefined;
    const srv = await startServer((req, res) => {
      probes += 1;
      sawAuthHeader = req.headers.authorization;
      if (probes < 3) {
        res.writeHead(503);
        res.end("warming");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"status":"ready"}');
    });
    cleanups.push(srv.close);

    const client = createWakeIt({
      backend: {
        health: {
          url: `${srv.url}/health`,
          headers: { Authorization: "Bearer super-secret-token" },
        },
        isReady: async (r) => r.ok && ((await r.json()) as { status?: string }).status === "ready",
        poll: { intervalMs: 20, maxAttempts: 5 },
      },
    });
    cleanups.push(() => Promise.resolve(client.dispose()));

    const value = await client.execute(() => "ok", { readiness: true });
    expect(value).toBe("ok");
    expect(probes).toBe(3);
    expect(sawAuthHeader).toBe("Bearer super-secret-token");
    expect(client.getReadiness().status).toBe("ready");
  });

  it("recognizes 204 No Content with the default validator", async () => {
    const srv = await startServer((_req, res) => {
      res.writeHead(204);
      res.end();
    });
    cleanups.push(srv.close);

    const client = createWakeIt({ backend: { health: `${srv.url}/health` } });
    cleanups.push(() => Promise.resolve(client.dispose()));

    await client.ensureReady();
    expect(client.getReadiness().status).toBe("ready");
  });

  it("aborts a hanging HTTP probe on timeout without leaking secret headers or URLs", async () => {
    let abortedOnServer = false;
    const srv = await startServer((req) => {
      req.on("close", () => {
        abortedOnServer = true;
      });
      // Never respond
    });
    cleanups.push(srv.close);

    const client = createWakeIt({
      backend: {
        health: {
          url: `${srv.url}/secret-health?token=topsecret`,
          headers: { "X-Secret": "do-not-leak" },
          timeoutMs: 60,
        },
        poll: { intervalMs: 10, maxAttempts: 1, maxDurationMs: 500 },
      },
    });
    cleanups.push(() => Promise.resolve(client.dispose()));

    let caught: unknown;
    try {
      await client.ensureReady();
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(WakeItReadinessError);
    const err = caught as WakeItReadinessError;
    expect(err.code).toBe("timeout");
    expect(err.message).not.toContain("topsecret");
    expect(err.message).not.toContain("do-not-leak");
    expect(err.message).not.toContain(srv.url);
    expect(err.cause).toBeUndefined();
    await new Promise((r) => setTimeout(r, 30));
    expect(abortedOnServer).toBe(true);
  });

  it("classifies connection reset and connection refused as unreachable without exposing socket internals", async () => {
    const resetSrv = await startServer((req) => {
      req.socket.destroy();
    });
    cleanups.push(resetSrv.close);

    const resetClient = createWakeIt({
      backend: {
        health: `${resetSrv.url}/health`,
        poll: { intervalMs: 10, maxAttempts: 1 },
      },
    });
    cleanups.push(() => Promise.resolve(resetClient.dispose()));

    await expect(resetClient.ensureReady()).rejects.toMatchObject({
      code: "unreachable",
    });

    // Obtain a closed port
    const closedSrv = await startServer((_req, res) => res.end());
    const closedUrl = closedSrv.url;
    await closedSrv.close();

    const refusedClient = createWakeIt({
      backend: {
        health: `${closedUrl}/health`,
        poll: { intervalMs: 10, maxAttempts: 1 },
      },
    });
    cleanups.push(() => Promise.resolve(refusedClient.dispose()));

    await expect(refusedClient.ensureReady()).rejects.toMatchObject({
      code: "unreachable",
    });
  });

  it("classifies invalid-response when validator throws on real response", async () => {
    const srv = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("not-json-body-secret");
    });
    cleanups.push(srv.close);

    const client = createWakeIt({
      backend: {
        health: `${srv.url}/health`,
        isReady: async (r) => {
          await r.json();
          return true;
        },
        poll: { intervalMs: 10, maxAttempts: 1 },
      },
    });
    cleanups.push(() => Promise.resolve(client.dispose()));

    let caught: unknown;
    try {
      await client.ensureReady();
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(WakeItReadinessError);
    const err = caught as WakeItReadinessError;
    expect(err.code).toBe("invalid-response");
    expect(err.message).not.toContain("not-json-body-secret");
    expect(err.cause).toBeUndefined();
  });
});

