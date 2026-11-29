import type { OperationSnapshot, ReadinessSnapshot } from "../core/types";
import type { OperationSettledPayload } from "../shared/channel";
import type { FailureNotice, MachineState } from "./types";

export const DEFAULT_MIN_VISIBLE_MS = 400;

export const INITIAL_MACHINE_STATE: MachineState = Object.freeze({
  status: "hidden",
  openedAt: undefined,
  lastPhase: "request-slow",
  lastBackend: undefined,
  failureNotice: undefined,
  dismissedIds: new Set<string>(),
});

export type MachineEvent =
  | { readonly type: "SETTLED"; readonly payload: OperationSettledPayload }
  | {
      readonly type: "SNAPSHOT";
      readonly operations: readonly OperationSnapshot[];
      readonly readiness: ReadinessSnapshot | undefined;
      readonly now: number;
      readonly minVisibleMs: number;
    }
  | { readonly type: "MIN_VISIBLE_ELAPSED"; readonly now: number; readonly minVisibleMs: number }
  | { readonly type: "DISMISS"; readonly operations: readonly OperationSnapshot[] };

export type MachineEffect = { readonly type: "arm-min-visible"; readonly delayMs: number };

export interface MachineTransition {
  readonly state: MachineState;
  readonly effects: readonly MachineEffect[];
}

export function visibleOperations(
  operations: readonly OperationSnapshot[],
  dismissedIds: ReadonlySet<string>,
): readonly OperationSnapshot[] {
  return operations.filter(
    (op) => op.slowness === "slow" && op.experience && !dismissedIds.has(op.id),
  );
}

export function activePhase(
  visible: readonly OperationSnapshot[],
): "readiness-pending" | "request-slow" {
  return visible.some((op) => op.stage === "awaiting-readiness")
    ? "readiness-pending"
    : "request-slow";
}

export function targetBackend(
  visible: readonly OperationSnapshot[],
  state: MachineState,
): string | undefined {
  if (visible.length === 0 && state.failureNotice !== undefined) {
    return state.failureNotice.backend;
  }
  const waiting = visible.find(
    (op) => op.stage === "awaiting-readiness" && op.backend !== undefined,
  );
  if (waiting?.backend !== undefined) return waiting.backend;
  const anyWithBackend = visible.find((op) => op.backend !== undefined);
  return anyWithBackend?.backend ?? state.lastBackend;
}

export function stepMachine(state: MachineState, event: MachineEvent): MachineTransition {
  switch (event.type) {
    case "SETTLED": {
      const { payload } = event;
      const wasDismissed = state.dismissedIds.has(payload.id);
      let nextDismissed = state.dismissedIds;
      if (wasDismissed) {
        const copy = new Set(state.dismissedIds);
        copy.delete(payload.id);
        nextDismissed = copy;
      }

      let nextNotice: FailureNotice | undefined = state.failureNotice;
      if (
        !wasDismissed &&
        payload.outcome === "rejected" &&
        payload.origin === "readiness" &&
        payload.code !== undefined &&
        payload.code !== "aborted" &&
        payload.slowness === "slow"
      ) {
        nextNotice = Object.freeze({
          backend: payload.backend ?? "default",
          code: payload.code,
        });
      }

      if (nextDismissed === state.dismissedIds && nextNotice === state.failureNotice) {
        return { state, effects: [] };
      }
      return {
        state: Object.freeze({
          ...state,
          dismissedIds: nextDismissed,
          failureNotice: nextNotice,
        }),
        effects: [],
      };
    }

    case "SNAPSHOT": {
      const visible = visibleOperations(event.operations, state.dismissedIds);
      if (visible.length > 0) {
        const phase = activePhase(visible);
        const backend = targetBackend(visible, state);
        const openedAt =
          state.status === "showing" || state.status === "lingering" ? state.openedAt : event.now;
        return {
          state: Object.freeze({
            ...state,
            status: "showing",
            openedAt,
            lastPhase: phase,
            lastBackend: backend,
          }),
          effects: [],
        };
      }

      // No visible operations remain.
      if (state.failureNotice !== undefined) {
        const recovered =
          event.readiness !== undefined &&
          event.readiness.backend === state.failureNotice.backend &&
          event.readiness.status === "ready";
        if (recovered) {
          return {
            state: Object.freeze({
              ...state,
              status: "hidden",
              openedAt: undefined,
              lastBackend: undefined,
              failureNotice: undefined,
            }),
            effects: [],
          };
        }
        return {
          state: Object.freeze({
            ...state,
            status: "failed",
            openedAt: undefined,
            lastBackend: state.failureNotice.backend,
          }),
          effects: [],
        };
      }

      if (state.status === "hidden" || state.status === "failed") {
        return { state, effects: [] };
      }

      const elapsed =
        state.openedAt === undefined ? event.minVisibleMs : event.now - state.openedAt;
      const remaining = event.minVisibleMs - elapsed;
      if (remaining > 0) {
        return {
          state: Object.freeze({
            ...state,
            status: "lingering",
          }),
          effects: [{ type: "arm-min-visible", delayMs: remaining }],
        };
      }

      return {
        state: Object.freeze({
          ...state,
          status: "hidden",
          openedAt: undefined,
          lastBackend: undefined,
        }),
        effects: [],
      };
    }

    case "MIN_VISIBLE_ELAPSED": {
      if (state.status !== "lingering") return { state, effects: [] };
      const elapsed =
        state.openedAt === undefined ? event.minVisibleMs : event.now - state.openedAt;
      const remaining = event.minVisibleMs - elapsed;
      if (remaining > 0) {
        return { state, effects: [{ type: "arm-min-visible", delayMs: remaining }] };
      }
      return {
        state: Object.freeze({
          ...state,
          status: "hidden",
          openedAt: undefined,
          lastBackend: undefined,
        }),
        effects: [],
      };
    }

    case "DISMISS": {
      const nextDismissed = new Set(state.dismissedIds);
      for (const op of event.operations) {
        if (op.slowness === "slow" && op.experience) nextDismissed.add(op.id);
      }
      return {
        state: Object.freeze({
          ...state,
          status: "hidden",
          openedAt: undefined,
          lastBackend: undefined,
          failureNotice: undefined,
          dismissedIds: nextDismissed,
        }),
        effects: [],
      };
    }
  }
}
