import { act, fireEvent, render, screen } from "@testing-library/react";
import { StrictMode } from "react";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { assembleClient } from "../../src/core/client";
import { createEngine } from "../../src/core/engine";
import type { FetchLike, WakeItConfig } from "../../src/core/types";
import { WakeItProvider, type ExperienceProps } from "../../src/react/index";
import { createOnline, res } from "../helpers/readiness";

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
    thresholdMs: 100,
  },
  fetch: FetchLike = () => Promise.resolve(res(200)),
) {
  const online = createOnline();
  const engine = createEngine(config, { fetch, online: online.source, reportError: vi.fn() });
  const client = assembleClient(engine);
  return { engine, client };
}

const flush = async (): Promise<void> => {
  await vi.advanceTimersByTimeAsync(0);
};

describe("default waiting experience: visibility, copy, and cancellation", () => {
  it("renders nothing below threshold and injects styles only when visible", async () => {
    vi.useFakeTimers();
    const { client } = setup({ thresholdMs: 200 });

    const view = render(
      <WakeItProvider client={client}>
        <p>app</p>
      </WakeItProvider>,
    );
    expect(document.head.querySelector("style[data-wakeit-styles]")).toBeNull();

    const d = deferred();
    let op!: Promise<void>;
    await act(async () => {
      op = client.execute(() => d.promise);
      await vi.advanceTimersByTimeAsync(150);
    });
    expect(screen.queryByRole("status")).toBeNull();
    expect(document.head.querySelector("style[data-wakeit-styles]")).toBeNull();

    await act(async () => {
      d.resolve();
      await op;
      await flush();
    });
    expect(screen.queryByRole("status")).toBeNull();

    view.unmount();
    client.dispose();
  });

  it("shows slow operation without cold-start claims and closes after minVisibleMs", async () => {
    vi.useFakeTimers();
    const { client } = setup({ thresholdMs: 100 });

    const view = render(
      <WakeItProvider client={client} minVisibleMs={300}>
        <p>app</p>
      </WakeItProvider>,
    );

    const d = deferred();
    let op!: Promise<void>;
    await act(async () => {
      op = client.execute(() => d.promise);
      await vi.advanceTimersByTimeAsync(100);
    });

    const status = screen.getByRole("status");
    expect(status.getAttribute("aria-live")).toBe("polite");
    expect(status.textContent).toContain("This is taking longer than usual");
    expect(status.textContent?.toLowerCase()).not.toMatch(/wake|sleep|cold/);
    // Non-cancellable by default: Cancel button must be absent, Dismiss present
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
    expect(screen.getByRole("button", { name: "Dismiss" })).toBeTruthy();
    expect(document.head.querySelector("style[data-wakeit-styles]")).not.toBeNull();

    await act(async () => {
      d.resolve();
      await op;
      await vi.advanceTimersByTimeAsync(200);
    });
    // Still lingering for minVisibleMs
    expect(screen.getByRole("status")).toBeTruthy();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(screen.queryByRole("status")).toBeNull();
    expect(document.head.querySelector("style[data-wakeit-styles]")).toBeNull();

    view.unmount();
    client.dispose();
  });

  it("supports cancellable operations even when fn ignores AbortSignal", async () => {
    vi.useFakeTimers();
    const { client } = setup({ thresholdMs: 50 });

    const view = render(
      <WakeItProvider client={client} minVisibleMs={0}>
        <p>app</p>
      </WakeItProvider>,
    );

    const d = deferred<string>();
    let opSignal!: AbortSignal;
    let opPromise!: Promise<string>;
    await act(async () => {
      opPromise = client.execute(
        ({ signal }) => {
          opSignal = signal;
          // Intentionally ignore signal; settle manually later
          return d.promise;
        },
        { cancellable: true },
      );
      await vi.advanceTimersByTimeAsync(50);
    });

    const cancelBtn = screen.getByRole("button", { name: "Cancel" });
    await act(async () => {
      fireEvent.click(cancelBtn);
      await flush();
    });

    expect(opSignal.aborted).toBe(true);
    expect(screen.getByText("Cancellation requested…")).toBeTruthy();
    expect((cancelBtn as HTMLButtonElement).disabled).toBe(true);
    // Stays open until fn actually settles
    expect(screen.getByRole("status")).toBeTruthy();

    await act(async () => {
      d.resolve("completed-anyway");
      await flush();
    });
    expect(await opPromise).toBe("completed-anyway");
    expect(screen.queryByRole("status")).toBeNull();

    view.unmount();
    client.dispose();
  });

  it("renders readiness-failed as alert and triggers Check again re-probe", async () => {
    vi.useFakeTimers();
    let ready = false;
    const { client } = setup(
      {
        backend: {
          health: "https://api.test/health",
          poll: { intervalMs: 100, maxAttempts: 2 },
        },
        thresholdMs: 50,
      },
      () => Promise.resolve(res(ready ? 200 : 503)),
    );

    const view = render(
      <WakeItProvider client={client} minVisibleMs={0}>
        <p>app</p>
      </WakeItProvider>,
    );

    const fn = vi.fn(() => "unused");
    let failed!: Promise<unknown>;
    await act(async () => {
      failed = client.execute(fn, { readiness: true }).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(50);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
      await failed;
      await flush();
    });

    expect(fn).not.toHaveBeenCalled();
    const alert = screen.getByRole("alert");
    expect(alert.getAttribute("aria-live")).toBe("assertive");
    expect(alert.textContent).toContain("Backend isn't ready yet");

    ready = true;
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Check again" }));
      await flush();
    });
    expect(screen.queryByRole("alert")).toBeNull();

    view.unmount();
    client.dispose();
  });
});

describe("customization, error boundary, and nested hosts", () => {
  it("supports custom messages, theme, presentation, placement, animation, nonce, actions, and slot", async () => {
    vi.useFakeTimers();
    const { client } = setup({ thresholdMs: 50 });
    const customClick = vi.fn();

    const view = render(
      <WakeItProvider
        client={client}
        theme="dark"
        presentation="banner"
        placement="top"
        animation="none"
        nonce="csp-123"
        minVisibleMs={0}
        messages={{
          title: (ctx) => `Custom (${ctx.operations.length})`,
          description: "Hold tight",
          dismissLabel: "Hide",
        }}
        actions={[{ label: "Details", onClick: customClick }]}
        slot={({ phase }) => <span data-testid="game-slot">{`mini-slot:${phase}`}</span>}
      >
        <p>app</p>
      </WakeItProvider>,
    );

    const d = deferred();
    let op!: Promise<void>;
    await act(async () => {
      op = client.execute(() => d.promise);
      await vi.advanceTimersByTimeAsync(50);
    });

    const root = document.querySelector(".wakeit-root") as HTMLElement;
    expect(root.getAttribute("data-wakeit-theme")).toBe("dark");
    expect(root.getAttribute("data-wakeit-presentation")).toBe("banner");
    expect(root.getAttribute("data-wakeit-placement")).toBe("top");
    expect(root.getAttribute("data-wakeit-animation")).toBe("none");
    expect(screen.getByText("Custom (1)")).toBeTruthy();
    expect(screen.getByText("Hold tight")).toBeTruthy();
    expect(screen.getByTestId("game-slot").textContent).toBe("mini-slot:request-slow");

    const styleEl = document.head.querySelector("style[data-wakeit-styles]");
    expect(styleEl?.getAttribute("nonce")).toBe("csp-123");
    expect(styleEl?.textContent).toContain("@media (prefers-reduced-motion: reduce)");

    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    expect(customClick).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Hide" }));
    expect(screen.queryByRole("status")).toBeNull();

    await act(async () => {
      d.resolve();
      await op;
    });
    view.unmount();
    client.dispose();
  });

  it("supports full custom experience replacement and contains thrown errors with fallback", async () => {
    vi.useFakeTimers();
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { client } = setup({ thresholdMs: 50 });

    function CustomScreen({ phase, operations, actions }: ExperienceProps) {
      return (
        <div data-testid="custom">
          <span>{`${phase}:${operations.length}`}</span>
          <button onClick={() => actions.dismiss()}>Custom Hide</button>
        </div>
      );
    }

    const view = render(
      <WakeItProvider client={client} experience={CustomScreen} minVisibleMs={0}>
        <p>app</p>
      </WakeItProvider>,
    );

    const d = deferred();
    let op!: Promise<void>;
    await act(async () => {
      op = client.execute(() => d.promise);
      await vi.advanceTimersByTimeAsync(50);
    });

    expect(screen.getByTestId("custom").textContent).toContain("request-slow:1");
    expect(screen.queryByRole("status")).toBeNull();

    // Switch to a throwing custom component -> falls back to default UI without hurting the op
    function BrokenScreen(): null {
      throw new Error("boom in custom UI");
    }
    view.rerender(
      <WakeItProvider client={client} experience={BrokenScreen} minVisibleMs={0}>
        <p>app</p>
      </WakeItProvider>,
    );
    expect(screen.getByRole("status")).toBeTruthy();

    await act(async () => {
      d.resolve();
      await op;
      await flush();
    });
    expect(await Promise.resolve("ok")).toBe("ok");

    errSpy.mockRestore();
    view.unmount();
    client.dispose();
  });

  it("validates invalid provider configuration props", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { client } = setup();

    expect(() =>
      render(<WakeItProvider client={client} theme={"neon" as unknown as "light"} />),
    ).toThrow(/theme/);
    expect(() => render(<WakeItProvider client={client} minVisibleMs={-5} />)).toThrow(
      /minVisibleMs/,
    );
    expect(() =>
      render(
        <WakeItProvider client={client} actions={[{ label: "", onClick: () => undefined }]} />,
      ),
    ).toThrow(/action/);

    errSpy.mockRestore();
    client.dispose();
  });

  it("renders only one host for nested providers sharing the same client", async () => {
    vi.useFakeTimers();
    const { client } = setup({ thresholdMs: 50 });

    const view = render(
      <WakeItProvider client={client} minVisibleMs={0}>
        <WakeItProvider client={client} minVisibleMs={0}>
          <p>nested</p>
        </WakeItProvider>
      </WakeItProvider>,
    );

    const d = deferred();
    let op!: Promise<void>;
    await act(async () => {
      op = client.execute(() => d.promise);
      await vi.advanceTimersByTimeAsync(50);
    });

    expect(screen.getAllByRole("status")).toHaveLength(1);

    await act(async () => {
      d.resolve();
      await op;
      await flush();
    });
    view.unmount();
    client.dispose();
  });
});

describe("accessibility, overlay focus, and lifecycle cleanup", () => {
  it("does not steal focus in card mode and manages dialog focus/Escape/restore in overlay mode", async () => {
    vi.useFakeTimers();
    const { client } = setup({ thresholdMs: 50 });

    const view = render(
      <WakeItProvider client={client} presentation="card" minVisibleMs={0}>
        <input aria-label="Email" />
      </WakeItProvider>,
    );

    const input = screen.getByLabelText("Email");
    input.focus();
    expect(document.activeElement).toBe(input);

    const d1 = deferred();
    let p1!: Promise<void>;
    await act(async () => {
      p1 = client.execute(() => d1.promise);
      await vi.advanceTimersByTimeAsync(50);
    });
    // Non-modal card preserves user focus
    expect(document.activeElement).toBe(input);
    expect(screen.getByRole("status").getAttribute("aria-modal")).toBeNull();

    await act(async () => {
      d1.resolve();
      await p1;
      await flush();
    });

    // Switch to opt-in modal overlay: manages focus, Tab trap, Escape dismiss, and restores focus
    view.rerender(
      <WakeItProvider client={client} presentation="overlay" minVisibleMs={0}>
        <input aria-label="Email" />
      </WakeItProvider>,
    );

    input.focus();
    const d2 = deferred();
    let p2!: Promise<void>;
    await act(async () => {
      p2 = client.execute(() => d2.promise, { cancellable: true });
      await vi.advanceTimersByTimeAsync(50);
    });

    const dialog = screen.getByRole("dialog");
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(dialog.contains(document.activeElement)).toBe(true);

    // Tab wraps within overlay
    const cancelBtn = screen.getByRole("button", { name: "Cancel" });
    const dismissBtn = screen.getByRole("button", { name: "Dismiss" });
    dismissBtn.focus();
    fireEvent.keyDown(dialog, { key: "Tab" });
    expect(document.activeElement).toBe(cancelBtn);
    fireEvent.keyDown(dialog, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(dismissBtn);

    // Escape dismisses and restores focus to the input
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(input);

    await act(async () => {
      d2.resolve();
      await p2;
    });
    view.unmount();
    client.dispose();
  });

  it("cleans up subscriptions, timers, and styles on unmount, StrictMode, and dispose", async () => {
    vi.useFakeTimers();
    const { client, engine } = setup({ thresholdMs: 50 });

    const view = render(
      <StrictMode>
        <WakeItProvider client={client} minVisibleMs={400}>
          <p>strict</p>
        </WakeItProvider>
      </StrictMode>,
    );

    expect(engine.store.subscriberCount()).toBe(1);

    const d = deferred();
    let op!: Promise<void>;
    await act(async () => {
      op = client.execute(() => d.promise);
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(screen.getByRole("status")).toBeTruthy();

    // Unmount mid-operation -> zero timers/subscribers/styles
    view.unmount();
    await flush();
    expect(engine.store.subscriberCount()).toBe(0);
    expect(document.head.querySelector("style[data-wakeit-styles]")).toBeNull();
    expect(vi.getTimerCount()).toBe(0);

    // Settling after unmount must not throw or warn
    d.resolve();
    await op;
    await flush();
    expect(vi.getTimerCount()).toBe(0);

    // Disposing while mounted also stays clean
    const view2 = render(
      <WakeItProvider client={client} minVisibleMs={0}>
        <p>two</p>
      </WakeItProvider>,
    );
    client.dispose();
    await flush();
    expect(engine.store.subscriberCount()).toBe(0);
    view2.unmount();
  });

  it("renders nothing and injects no styles during SSR", () => {
    const { client } = setup({ thresholdMs: 50 });
    const html = renderToString(
      <WakeItProvider client={client}>
        <span>ssr-ok</span>
      </WakeItProvider>,
    );
    expect(html).toBe("<span>ssr-ok</span>");
    client.dispose();
  });
});
