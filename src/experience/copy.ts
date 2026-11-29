import type { ReadinessSnapshot } from "../core/types";
import type { ExperiencePhase, FailureCode, OperationInfo } from "./types";

export interface ExperienceCopy {
  readonly title: string;
  readonly description: string;
  readonly cancelNote?: string;
}

export interface CopyInput {
  readonly phase: ExperiencePhase;
  readonly readiness: ReadinessSnapshot | undefined;
  readonly operations: readonly OperationInfo[];
  readonly mayColdStart: boolean;
  readonly failureCode: FailureCode | undefined;
}

function pendingCopy(
  readiness: ReadinessSnapshot | undefined,
  mayColdStart: boolean,
): ExperienceCopy {
  if (readiness?.status === "offline") {
    return {
      title: "Waiting for network connection",
      description:
        "You appear to be offline. Your request will continue once connectivity returns.",
    };
  }
  if (mayColdStart && (readiness?.status === "not-ready" || readiness?.status === "unreachable")) {
    return {
      title: "Backend is starting up",
      description: "This service may take a moment to wake up before your request can run.",
    };
  }
  if (readiness?.status === "unreachable" && readiness.reason === "network-error") {
    return {
      title: "Can't reach the backend yet",
      description: "Still trying to connect to the backend before running your request.",
    };
  }
  if (readiness?.status === "unreachable" && readiness.reason === "timeout") {
    return {
      title: "The backend hasn't responded yet",
      description: "Waiting for a readiness response within the time limit.",
    };
  }
  return {
    title: "Checking backend readiness",
    description: "Confirming the backend is ready before starting your request.",
  };
}

function slowCopy(readiness: ReadinessSnapshot | undefined): ExperienceCopy {
  if (readiness?.status === "ready") {
    return {
      title: "Backend is responding",
      description: "Still waiting for your request to finish.",
    };
  }
  return {
    title: "This is taking longer than usual",
    description: "Your request is still running.",
  };
}

function failedCopy(
  failureCode: FailureCode | undefined,
  readiness: ReadinessSnapshot | undefined,
): ExperienceCopy {
  const code = failureCode ?? readiness?.reason;
  switch (code) {
    case "offline":
      return {
        title: "You appear to be offline",
        description: "No network connection was available to reach the backend.",
      };
    case "timeout":
      return {
        title: "The backend hasn't responded yet",
        description: "Readiness could not be confirmed within the time limit.",
      };
    case "unreachable":
    case "network-error":
      return {
        title: "Can't reach the backend",
        description: "No response was received from the backend health check.",
      };
    case "invalid-response":
      return {
        title: "Unexpected readiness response",
        description: "The backend answered, but its readiness response could not be verified.",
      };
    default:
      return {
        title: "Backend isn't ready yet",
        description: "The backend responded, but reported that it is not ready.",
      };
  }
}

/**
 * Evidence-based copy selection (REQUIREMENTS §5.2, STATE_MACHINES §4).
 * Never makes unsupported cold-start claims, never blames timeouts on downtime,
 * and never implies operation completion, success, or cancellation.
 */
export function selectCopy(input: CopyInput): ExperienceCopy {
  let base: ExperienceCopy;
  if (input.phase === "readiness-pending") {
    base = pendingCopy(input.readiness, input.mayColdStart);
  } else if (input.phase === "readiness-failed") {
    base = failedCopy(input.failureCode, input.readiness);
  } else {
    base = slowCopy(input.readiness);
  }

  if (input.operations.some((op) => op.cancelRequested)) {
    return { ...base, cancelNote: "Cancellation requested…" };
  }
  return base;
}
