import type { AxiosInstance, AxiosResponse, InternalAxiosRequestConfig } from "axios";
import type { ExecuteOptions, WakeIt } from "../core/types";

/** Narrow client surface required by the Axios adapter (ARCHITECTURE §2.1). */
export type WakeItAxiosClient = Pick<WakeIt, "execute">;

export interface AttachWakeItOptions {
  /** Group label for per-group thresholds and UI filtering. Default `"default"`. */
  readonly group?: string;
  /** Slow-operation threshold in ms for requests sent through this Axios instance. */
  readonly thresholdMs?: number;
  /**
   * Readiness wait behavior before sending an Axios request (`true` or `{ backend?, onFailure? }`).
   */
  readonly readiness?: ExecuteOptions["readiness"];
  /** `false` hides tracked Axios requests from the waiting UI while monitoring continues. */
  readonly experience?: false;
  /** Predicate deciding whether to track a request. Returning `false` skips WakeIt completely. */
  readonly filter?: (config: InternalAxiosRequestConfig) => boolean;
}

const BRIDGE_SYMBOL = Symbol("wakeit.axios.bridge");
const MAX_TIMER_MS = 2_147_483_647;
const OPTION_KEYS = ["group", "thresholdMs", "readiness", "experience", "filter"] as const;

type BridgeSettle = (ok: boolean, value?: unknown) => void;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function isAbortSignalLike(value: unknown): value is AbortSignal {
  const candidate = value as Partial<AbortSignal> | null;
  return (
    typeof candidate === "object" &&
    candidate !== null &&
    typeof candidate.aborted === "boolean" &&
    typeof candidate.addEventListener === "function"
  );
}

function validateArgs(
  axiosInstance: unknown,
  client: unknown,
  options: unknown,
): AttachWakeItOptions {
  const instance = axiosInstance as Partial<AxiosInstance> | null;
  if (
    (typeof instance !== "object" && typeof instance !== "function") ||
    instance === null ||
    typeof instance.interceptors?.request?.use !== "function" ||
    typeof instance.interceptors?.request?.eject !== "function" ||
    typeof instance.interceptors?.response?.use !== "function" ||
    typeof instance.interceptors?.response?.eject !== "function"
  ) {
    throw new Error("attachWakeIt requires a valid AxiosInstance.");
  }

  const wakeit = client as Partial<WakeItAxiosClient> | null;
  if (typeof wakeit !== "object" || wakeit === null || typeof wakeit.execute !== "function") {
    throw new Error("attachWakeIt requires a valid WakeIt client.");
  }

  if (options === undefined) return {};
  if (!isRecord(options)) {
    throw new Error("Invalid attachWakeIt options: options must be an object.");
  }
  for (const key of Object.keys(options)) {
    if (!(OPTION_KEYS as readonly string[]).includes(key)) {
      throw new Error(
        `Invalid attachWakeIt option: \`${key}\` is not supported (supported: ${OPTION_KEYS.join(", ")}).`,
      );
    }
  }

  const { group, thresholdMs, readiness, experience, filter } = options;
  if (group !== undefined && (typeof group !== "string" || group === "")) {
    throw new Error("Invalid attachWakeIt option: `group` must be a non-empty string.");
  }
  if (
    thresholdMs !== undefined &&
    (typeof thresholdMs !== "number" ||
      !Number.isFinite(thresholdMs) ||
      thresholdMs < 0 ||
      thresholdMs > MAX_TIMER_MS)
  ) {
    throw new Error(
      "Invalid attachWakeIt option: `thresholdMs` must be a finite number between 0 and 2147483647.",
    );
  }
  if (experience !== undefined && experience !== false) {
    throw new Error("Invalid attachWakeIt option: `experience` can only be `false`.");
  }
  if (filter !== undefined && typeof filter !== "function") {
    throw new Error("Invalid attachWakeIt option: `filter` must be a function.");
  }
  if (readiness !== undefined && typeof readiness !== "boolean") {
    if (!isRecord(readiness)) {
      throw new Error("Invalid attachWakeIt option: `readiness` must be a boolean or an object.");
    }
    const { backend, onFailure, ...rest } = readiness;
    const unknown = Object.keys(rest)[0];
    if (unknown !== undefined) {
      throw new Error(
        `Invalid attachWakeIt option: \`readiness.${unknown}\` is not supported (supported: backend, onFailure).`,
      );
    }
    if (backend !== undefined && (typeof backend !== "string" || backend === "")) {
      throw new Error(
        "Invalid attachWakeIt option: `readiness.backend` must be a non-empty string.",
      );
    }
    if (onFailure !== undefined && onFailure !== "reject" && onFailure !== "proceed") {
      throw new Error(
        'Invalid attachWakeIt option: `readiness.onFailure` must be "reject" or "proceed".',
      );
    }
  }

  return options;
}

function attachBridge(config: InternalAxiosRequestConfig, settle: BridgeSettle): void {
  (config as unknown as Record<symbol, BridgeSettle | undefined>)[BRIDGE_SYMBOL] = settle;
}

function consumeBridge(config: unknown): BridgeSettle | undefined {
  if (typeof config !== "object" || config === null) return undefined;
  const record = config as Record<symbol, BridgeSettle | undefined>;
  const settle = record[BRIDGE_SYMBOL];
  if (settle !== undefined) {
    delete record[BRIDGE_SYMBOL];
  }
  return settle;
}

/**
 * Observes requests on `axiosInstance` through WakeIt's `execute` primitive using a settlement
 * bridge over Axios interceptors (ARCHITECTURE §9, AD-16).
 *
 * Returns an idempotent `detach()` function that ejects the interceptors and releases any
 * in-flight tracking bridges. Observation-only: never alters request config, responses, or errors,
 * never retries requests, and never cancels Axios requests on UI Cancel clicks.
 */
export function attachWakeIt(
  axiosInstance: AxiosInstance,
  client: WakeItAxiosClient,
  options?: AttachWakeItOptions,
): () => void {
  const opts = validateArgs(axiosInstance, client, options);
  const { group, thresholdMs, readiness, experience, filter } = opts;

  let detached = false;
  const pendingBridges = new Set<BridgeSettle>();

  const makeExecuteOptions = (signal: AbortSignal | undefined): ExecuteOptions => ({
    ...(group === undefined ? {} : { group }),
    ...(thresholdMs === undefined ? {} : { thresholdMs }),
    ...(readiness === undefined ? {} : { readiness }),
    ...(experience === undefined ? {} : { experience }),
    ...(signal === undefined ? {} : { signal }),
    // Axios requests are not cancellable through WakeIt UI Cancel (ARCHITECTURE §9).
    cancellable: false,
  });

  const requestInterceptorId = axiosInstance.interceptors.request.use(
    (config) => {
      if (detached) return config;
      if (filter !== undefined && !filter(config)) return config;

      let rawSettle!: BridgeSettle;
      let settled = false;
      const bridgePromise = new Promise<void>((resolve, reject) => {
        rawSettle = (ok, value) => {
          if (settled) return;
          settled = true;
          pendingBridges.delete(rawSettle);
          if (ok) resolve();
          // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- mirrors Axios's own rejection reason
          else reject(value);
        };
      });
      // Silenced: WakeIt's `execute` receives the outcome; avoids unhandled rejection warnings.
      bridgePromise.catch(() => undefined);

      let markStarted!: () => void;
      const startedPromise = new Promise<void>((resolve) => {
        markStarted = resolve;
      });

      const signal = isAbortSignalLike(config.signal) ? config.signal : undefined;
      let fnInvoked = false;
      const execution = client.execute(() => {
        fnInvoked = true;
        markStarted();
        return bridgePromise;
      }, makeExecuteOptions(signal));

      if (fnInvoked) {
        // Silence derived promise: Axios's own promise delivers the HTTP result/error.
        execution.catch(() => undefined);
        pendingBridges.add(rawSettle);
        attachBridge(config, rawSettle);
        return config;
      }

      // Async path: waiting on readiness (or immediate WakeItConfigError/WakeItReadinessError).
      return Promise.race([
        startedPromise.then(() => ({ ok: true as const })),
        execution.then(
          () => ({ ok: false as const, error: undefined }),
          (error: unknown) => ({ ok: false as const, error }),
        ),
      ]).then((result) => {
        if (result.ok) {
          execution.catch(() => undefined);
          if (!detached) {
            pendingBridges.add(rawSettle);
            attachBridge(config, rawSettle);
          } else {
            rawSettle(true);
          }
          return config;
        }
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- preserve exact readiness/config rejection
        return Promise.reject(result.error);
      });
    },
    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- preserve caller/interceptor rejection unchanged
    (error: unknown) => Promise.reject(error),
  );

  const responseInterceptorId = axiosInstance.interceptors.response.use(
    (response: AxiosResponse) => {
      const settle = consumeBridge(response?.config);
      settle?.(true);
      return response;
    },
    (error: unknown) => {
      const config =
        typeof error === "object" && error !== null
          ? (error as { config?: unknown }).config
          : undefined;
      const settle = consumeBridge(config);
      settle?.(false, error);
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- preserve Axios/interceptor rejection unchanged
      return Promise.reject(error);
    },
  );

  return () => {
    if (detached) return;
    detached = true;
    axiosInstance.interceptors.request.eject(requestInterceptorId);
    axiosInstance.interceptors.response.eject(responseInterceptorId);
    for (const settle of [...pendingBridges]) {
      settle(true);
    }
    pendingBridges.clear();
  };
}
