import { act, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createWakeIt } from "../../src/index";
import { WakeItProvider } from "../../src/react/index";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("hardening: React UI edge cases and 50 concurrent slow operations", () => {
  it("renders 50 concurrent slow operations as a single experience and closes after the last settles", async () => {
    vi.useFakeTimers();
    const client = createWakeIt({ thresholdMs: 50 });

    const view = render(
      <WakeItProvider client={client} minVisibleMs={0}>
        <p>app</p>
      </WakeItProvider>,
    );

    const resolvers: Array<() => void> = [];
    let promises: Array<Promise<void>> = [];

    await act(async () => {
      promises = Array.from({ length: 50 }, () =>
        client.execute(
          () =>
            new Promise<void>((resolve) => {
              resolvers.push(resolve);
            }),
        ),
      );
      await vi.advanceTimersByTimeAsync(50);
    });

    expect(screen.getAllByRole("status")).toHaveLength(1);
    expect(screen.getByText("50 operations in progress")).toBeTruthy();

    // Settle 49 of 50 -> stays open with 1 remaining
    await act(async () => {
      for (let i = 0; i < 49; i++) resolvers[i]?.();
      await Promise.all(promises.slice(0, 49));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getAllByRole("status")).toHaveLength(1);

    // Settle the last one -> closes cleanly
    await act(async () => {
      resolvers[49]?.();
      await promises[49];
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.queryByRole("status")).toBeNull();

    view.unmount();
    client.dispose();
  });

  it("does not re-throw an inline throwing slot across parent re-renders", async () => {
    vi.useFakeTimers();
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const client = createWakeIt({ thresholdMs: 50 });
    let slotCalls = 0;

    function Host() {
      const [tick, setTick] = useState(0);
      return (
        <WakeItProvider
          client={client}
          minVisibleMs={0}
          slot={() => {
            slotCalls += 1;
            throw new Error(`slot-boom-${tick}`);
          }}
        >
          <button onClick={() => setTick((t) => t + 1)}>rerender</button>
        </WakeItProvider>
      );
    }

    const view = render(<Host />);
    let resolveOp!: () => void;
    let op!: Promise<void>;
    await act(async () => {
      op = client.execute(
        () =>
          new Promise<void>((r) => {
            resolveOp = r;
          }),
      );
      await vi.advanceTimersByTimeAsync(50);
    });

    const callsAfterCatch = slotCalls;
    expect(screen.getByRole("status")).toBeTruthy();

    // Re-render parent -> boundary stays tripped instead of throwing again
    await act(async () => {
      screen.getByText("rerender").click();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(slotCalls).toBe(callsAfterCatch);

    await act(async () => {
      resolveOp();
      await op;
    });
    errSpy.mockRestore();
    view.unmount();
    client.dispose();
  });

  it("re-injects styles if the existing style element was removed from document.head", async () => {
    vi.useFakeTimers();
    const client = createWakeIt({ thresholdMs: 50 });

    const view = render(
      <WakeItProvider client={client} minVisibleMs={0}>
        <p>app</p>
      </WakeItProvider>,
    );

    let resolve1!: () => void;
    let op1!: Promise<void>;
    await act(async () => {
      op1 = client.execute(
        () =>
          new Promise<void>((r) => {
            resolve1 = r;
          }),
      );
      await vi.advanceTimersByTimeAsync(50);
    });
    const style1 = document.head.querySelector("style[data-wakeit-styles]");
    expect(style1).not.toBeNull();

    // Simulate external head cleanup while hidden/between mounts
    await act(async () => {
      resolve1();
      await op1;
      await vi.advanceTimersByTimeAsync(0);
    });
    style1?.remove();

    let resolve2!: () => void;
    let op2!: Promise<void>;
    await act(async () => {
      op2 = client.execute(
        () =>
          new Promise<void>((r) => {
            resolve2 = r;
          }),
      );
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(document.head.querySelector("style[data-wakeit-styles]")).not.toBeNull();

    await act(async () => {
      resolve2();
      await op2;
    });
    view.unmount();
    client.dispose();
  });
});

