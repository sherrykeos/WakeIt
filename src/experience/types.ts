import type { ReadinessSnapshot } from "../core/types";
import type { ChannelReadinessErrorCode } from "../shared/channel";

export type ExperiencePhase = "readiness-pending" | "request-slow" | "readiness-failed";
export type ExperienceTheme = "light" | "dark" | "auto";
export type ExperiencePresentation = "card" | "banner" | "overlay";
export type ExperiencePlacement =
  "top" | "bottom" | "top-right" | "bottom-right" | "bottom-left" | "top-left" | "center";
export type ExperienceAnimation = "auto" | "none";

export interface OperationInfo {
  readonly id: string;
  readonly kind: "request" | "readiness";
  readonly group: string;
  readonly backend?: string;
  readonly stage: "awaiting-readiness" | "running";
  readonly elapsedMs: number;
  readonly cancellable: boolean;
  readonly cancelRequested: boolean;
}

export interface ExperienceActions {
  readonly dismiss: () => void;
  readonly cancel: (operationId?: string) => void;
  readonly checkBackend: () => Promise<void>;
}

export interface ExperienceProps {
  readonly phase: ExperiencePhase;
  readonly readiness: ReadinessSnapshot | undefined;
  readonly operations: readonly OperationInfo[];
  readonly actions: ExperienceActions;
}

export interface ExperienceMessageContext {
  readonly phase: ExperiencePhase;
  readonly readiness: ReadinessSnapshot | undefined;
  readonly operations: readonly OperationInfo[];
}

export interface ExperienceMessages {
  readonly title?: string | ((context: ExperienceMessageContext) => string);
  readonly description?: string | ((context: ExperienceMessageContext) => string);
  readonly dismissLabel?: string;
  readonly cancelLabel?: string;
  readonly checkAgainLabel?: string;
}

export interface ExperienceCustomAction {
  readonly label: string;
  readonly onClick: (props: ExperienceProps) => void;
}

// ---------------------------------------------------------------------------
// Internal controller / reducer types
// ---------------------------------------------------------------------------

export type FailureCode = Exclude<ChannelReadinessErrorCode, "aborted">;

export interface FailureNotice {
  readonly backend: string;
  readonly code: FailureCode;
}

export type MachineStatus = "hidden" | "showing" | "lingering" | "failed";

export interface MachineState {
  readonly status: MachineStatus;
  readonly openedAt: number | undefined;
  readonly lastPhase: "readiness-pending" | "request-slow";
  readonly lastBackend: string | undefined;
  readonly failureNotice: FailureNotice | undefined;
  readonly dismissedIds: ReadonlySet<string>;
}

export interface ExperienceSnapshot {
  readonly visible: boolean;
  readonly phase: ExperiencePhase;
  readonly readiness: ReadinessSnapshot | undefined;
  readonly operations: readonly OperationInfo[];
  readonly mayColdStart: boolean;
  readonly failureCode: FailureCode | undefined;
}
