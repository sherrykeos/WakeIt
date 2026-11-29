/**
 * Narrow, versioned internal channel linking the core client to the experience controller
 * (ARCHITECTURE §2.1, AD-1). Never exported from public package entries.
 */
export const INTERNAL_CHANNEL_SYMBOL = Symbol.for("wakeit.internal.channel");
export const INTERNAL_CHANNEL_VERSION = 1;

export type ChannelReadinessErrorCode =
  "not-ready" | "unreachable" | "offline" | "timeout" | "invalid-response" | "aborted";

export interface OperationSettledPayload {
  readonly type: "operation-settled";
  readonly id: string;
  readonly kind: "request" | "readiness";
  readonly group: string;
  readonly backend?: string;
  readonly outcome: "fulfilled" | "rejected";
  readonly origin: "readiness" | "application";
  readonly code?: ChannelReadinessErrorCode;
  readonly slowness: "quiet" | "slow";
}

export interface InternalChannel {
  readonly version: number;
  readonly onSettled: (listener: (event: OperationSettledPayload) => void) => () => void;
  readonly mayColdStart: (backend: string) => boolean;
}
