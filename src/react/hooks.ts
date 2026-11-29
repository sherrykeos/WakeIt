import { useCallback, useSyncExternalStore } from "react";
import type { OperationSnapshot, ReadinessSnapshot, WakeIt } from "../core/types";
import { useWakeItClient } from "./context";

const EMPTY_OPERATIONS: readonly OperationSnapshot[] = Object.freeze([]);
const getEmptyOperations = (): readonly OperationSnapshot[] => EMPTY_OPERATIONS;
const getUndefined = (): undefined => undefined;

const serverReadinessCache = new Map<string, ReadinessSnapshot>();

function getServerReadiness(backend: string): ReadinessSnapshot {
  let snapshot = serverReadinessCache.get(backend);
  if (snapshot === undefined) {
    snapshot = Object.freeze({ backend, status: "unknown", attempts: 0 });
    serverReadinessCache.set(backend, snapshot);
  }
  return snapshot;
}

/**
 * Returns the `WakeIt` client from the nearest `<WakeItProvider>`.
 *
 * The returned client and all of its methods are bound closures and referentially stable while
 * the provider's `client` prop stays the same.
 */
export function useWakeIt(): WakeIt {
  return useWakeItClient();
}

/**
 * Subscribes to the readiness snapshot of `backend` (defaulting to `"default"`).
 *
 * During SSR, returns a constant `unknown` snapshot for the validated backend without exposing
 * live server-side client state. Re-renders only when the selected backend snapshot changes.
 */
export function useReadiness(backend?: string): ReadinessSnapshot {
  const client = useWakeItClient();
  const getSnapshot = useCallback(() => client.getReadiness(backend), [client, backend]);
  const getServerSnapshot = useCallback(
    () => getServerReadiness(client.getReadiness(backend).backend),
    [client, backend],
  );
  return useSyncExternalStore(client.subscribe, getSnapshot, getServerSnapshot);
}

/**
 * Subscribes to all live in-flight operations on the enclosing `WakeIt` client.
 *
 * During SSR, returns a constant empty array. Re-renders only when the live operations list
 * changes.
 */
export function useOperations(): readonly OperationSnapshot[] {
  const client = useWakeItClient();
  return useSyncExternalStore(client.subscribe, client.getOperations, getEmptyOperations);
}

/**
 * Subscribes to a single live operation by `operationId`, returning `undefined` when unknown or
 * already settled.
 *
 * Skips re-renders when unrelated operations start, change, or settle.
 */
export function useOperation(operationId: string): OperationSnapshot | undefined {
  const client = useWakeItClient();
  const getSnapshot = useCallback(
    () => client.getOperations().find((operation) => operation.id === operationId),
    [client, operationId],
  );
  return useSyncExternalStore(client.subscribe, getSnapshot, getUndefined);
}
