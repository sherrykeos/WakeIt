import type { OperationSnapshot, ReadinessSnapshot, WakeIt } from "../core/types";
import {
  INTERNAL_CHANNEL_SYMBOL,
  INTERNAL_CHANNEL_VERSION,
  type InternalChannel,
  type OperationSettledPayload,
} from "../shared/channel";
import {
  DEFAULT_MIN_VISIBLE_MS,
  INITIAL_MACHINE_STATE,
  activePhase,
  stepMachine,
  targetBackend,
  visibleOperations,
  type MachineEffect,
  type MachineEvent,
} from "./reducer";
import type { ExperienceActions, ExperienceSnapshot, OperationInfo } from "./types";

const EMPTY_INFO: readonly OperationInfo[] = Object.freeze([]);

export const HIDDEN_EXPERIENCE_SNAPSHOT: ExperienceSnapshot = Object.freeze({
  visible: false,
  phase: "request-slow",
  readiness: undefined,
  operations: EMPTY_INFO,
  mayColdStart: false,
  failureCode: undefined,
});

export interface ExperienceControllerOptions {
  readonly minVisibleMs?: number;
  readonly now?: () => number;
}

export interface ExperienceController {
  readonly subscribe: (listener: () => void) => () => void;
  readonly getSnapshot: () => ExperienceSnapshot;
  readonly actions: ExperienceActions;
}

function readInternalChannel(client: WakeIt): InternalChannel | undefined {
  const candidate = (client as unknown as Readonly<Record<symbol, unknown>>)[
    INTERNAL_CHANNEL_SYMBOL
  ];
  if (typeof candidate !== "object" || candidate === null) return undefined;
  const ch = candidate as Partial<InternalChannel>;
  if (
    ch.version !== INTERNAL_CHANNEL_VERSION ||
    typeof ch.onSettled !== "function" ||
    typeof ch.mayColdStart !== "function"
  ) {
    return undefined;
  }
  return ch as InternalChannel;
}

function readReadinessSafely(
  client: WakeIt,
  backend: string | undefined,
): ReadinessSnapshot | undefined {
  try {
    return client.getReadiness(backend);
  } catch {
    return undefined;
  }
}

function toOperationInfo(
  operations: readonly OperationSnapshot[],
  t: number,
): readonly OperationInfo[] {
  if (operations.length === 0) return EMPTY_INFO;
  return Object.freeze(
    operations.map((op) =>
      Object.freeze({
        id: op.id,
        kind: op.kind,
        group: op.group,
        ...(op.backend === undefined ? {} : { backend: op.backend }),
        stage: op.stage,
        elapsedMs: Math.max(0, t - op.startedAt),
        cancellable: op.cancellable,
        cancelRequested: op.cancelRequested,
      }),
    ),
  );
}

function sameOperations(a: readonly OperationInfo[], b: readonly OperationInfo[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const left = a[i];
    const right = b[i];
    if (
      left === undefined ||
      right === undefined ||
      left.id !== right.id ||
      left.stage !== right.stage ||
      left.cancelRequested !== right.cancelRequested ||
      left.cancellable !== right.cancellable ||
      left.group !== right.group ||
      left.backend !== right.backend
    ) {
      return false;
    }
  }
  return true;
}

function sameSnapshot(a: ExperienceSnapshot, b: ExperienceSnapshot): boolean {
  return (
    a === b ||
    (a.visible === b.visible &&
      a.phase === b.phase &&
      a.readiness === b.readiness &&
      a.mayColdStart === b.mayColdStart &&
      a.failureCode === b.failureCode &&
      sameOperations(a.operations, b.operations))
  );
}

function startUnrefTimer(callback: () => void, ms: number): () => void {
  const handle: unknown = setTimeout(callback, ms);
  if (typeof handle === "object" && handle !== null && "unref" in handle) {
    (handle as { unref(): void }).unref();
  }
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    clearTimeout(handle as Parameters<typeof clearTimeout>[0]);
  };
}

/**
 * Framework-free experience controller (STATE_MACHINES §4, ARCHITECTURE §3).
 *
 * Has zero side effects until subscribed. Subscribes to `client` and the internal settled-event
 * channel while listeners exist, and releases timers/subscriptions on last unsubscribe.
 */
export function createExperienceController(
  client: WakeIt,
  options: ExperienceControllerOptions = {},
): ExperienceController {
  const minVisibleMs = options.minVisibleMs ?? DEFAULT_MIN_VISIBLE_MS;
  const now = options.now ?? (() => Date.now());
  const channel = readInternalChannel(client);

  let state = INITIAL_MACHINE_STATE;
  let snapshot: ExperienceSnapshot = HIDDEN_EXPERIENCE_SNAPSHOT;
  let unsubClient: (() => void) | undefined;
  let unsubChannel: (() => void) | undefined;
  let cancelMinVisible: (() => void) | undefined;
  const listeners = new Set<() => void>();

  const clearMinVisible = (): void => {
    cancelMinVisible?.();
    cancelMinVisible = undefined;
  };

  const notify = (): void => {
    for (const listener of [...listeners]) {
      if (listeners.has(listener)) listener();
    }
  };

  const buildSnapshot = (t: number): ExperienceSnapshot => {
    if (state.status === "hidden") return HIDDEN_EXPERIENCE_SNAPSHOT;
    const ops = client.getOperations();
    const visible = visibleOperations(ops, state.dismissedIds);
    const backend = targetBackend(visible, state);
    const readiness = readReadinessSafely(client, backend);
    const phase =
      state.status === "failed"
        ? "readiness-failed"
        : visible.length > 0
          ? activePhase(visible)
          : state.lastPhase;
    const mayColdStart =
      backend !== undefined && channel !== undefined ? channel.mayColdStart(backend) : false;

    return Object.freeze({
      visible: true,
      phase,
      readiness,
      operations: toOperationInfo(visible, t),
      mayColdStart,
      failureCode: state.status === "failed" ? state.failureNotice?.code : undefined,
    });
  };

  const applyEffects = (effects: readonly MachineEffect[]): void => {
    for (const effect of effects) {
      if (
        effect.type === "arm-min-visible" &&
        listeners.size > 0 &&
        cancelMinVisible === undefined
      ) {
        cancelMinVisible = startUnrefTimer(() => {
          cancelMinVisible = undefined;
          const t = now();
          dispatch({ type: "MIN_VISIBLE_ELAPSED", now: t, minVisibleMs }, t, true);
        }, effect.delayMs);
      }
    }
  };

  function dispatch(event: MachineEvent, t: number, shouldNotify: boolean): void {
    const transition = stepMachine(state, event);
    state = transition.state;
    if (state.status !== "lingering") clearMinVisible();
    applyEffects(transition.effects);
    if (event.type === "SETTLED") return; // Followed by SNAPSHOT in the same flush or read.

    const next = buildSnapshot(t);
    if (!sameSnapshot(snapshot, next)) {
      snapshot = next;
      if (shouldNotify) notify();
    }
  }

  const syncFromClient = (shouldNotify: boolean): void => {
    const ops = client.getOperations();
    const visible = visibleOperations(ops, state.dismissedIds);
    const backend = targetBackend(visible, state);
    const readiness = readReadinessSafely(client, backend);
    const t = now();
    dispatch(
      { type: "SNAPSHOT", operations: ops, readiness, now: t, minVisibleMs },
      t,
      shouldNotify,
    );
  };

  const handleSettled = (payload: OperationSettledPayload): void => {
    dispatch({ type: "SETTLED", payload }, now(), false);
  };

  const attach = (): void => {
    state = INITIAL_MACHINE_STATE;
    snapshot = HIDDEN_EXPERIENCE_SNAPSHOT;
    unsubChannel = channel?.onSettled(handleSettled);
    unsubClient = client.subscribe(() => syncFromClient(true));
    syncFromClient(false);
  };

  const detach = (): void => {
    clearMinVisible();
    unsubClient?.();
    unsubClient = undefined;
    unsubChannel?.();
    unsubChannel = undefined;
    state = INITIAL_MACHINE_STATE;
    snapshot = HIDDEN_EXPERIENCE_SNAPSHOT;
  };

  const actions: ExperienceActions = Object.freeze({
    dismiss() {
      clearMinVisible();
      dispatch({ type: "DISMISS", operations: client.getOperations() }, now(), true);
    },
    cancel(operationId?: string) {
      if (operationId !== undefined) {
        client.cancel(operationId);
        return;
      }
      for (const op of snapshot.operations) {
        if (op.cancellable) client.cancel(op.id);
      }
    },
    checkBackend() {
      const backend =
        state.failureNotice?.backend ?? state.lastBackend ?? snapshot.readiness?.backend;
      return client
        .ensureReady(backend === undefined ? undefined : { backend })
        .catch(() => undefined);
    },
  });

  return {
    subscribe(listener) {
      const wasEmpty = listeners.size === 0;
      listeners.add(listener);
      if (wasEmpty) attach();
      return () => {
        if (!listeners.delete(listener)) return;
        if (listeners.size === 0) detach();
      };
    },
    getSnapshot: () => snapshot,
    actions,
  };
}
