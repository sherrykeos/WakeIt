import {
  createContext,
  createElement,
  useContext,
  useMemo,
  useSyncExternalStore,
  type ComponentType,
  type ReactElement,
  type ReactNode,
} from "react";
import type { WakeIt } from "../core/types";
import { HIDDEN_EXPERIENCE_SNAPSHOT, createExperienceController } from "../experience/controller";
import { DEFAULT_MIN_VISIBLE_MS } from "../experience/reducer";
import type {
  ExperienceAnimation,
  ExperienceCustomAction,
  ExperienceMessages,
  ExperiencePlacement,
  ExperiencePresentation,
  ExperienceProps,
  ExperienceTheme,
} from "../experience/types";
import { ExperienceErrorBoundary } from "./boundary";
import { DefaultWaitingExperience } from "./default-ui";

export interface WakeItProviderProps {
  /** Externally created WakeIt client. The provider never disposes it. */
  readonly client: WakeIt;
  readonly children?: ReactNode;
  /**
   * Custom waiting experience component replacing the built-in UI, or `false` to disable
   * waiting experience rendering (hooks-only mode). Omit to use the built-in UI.
   */
  readonly experience?: false | ComponentType<ExperienceProps>;
  /** Optional custom content slot rendered inside the built-in waiting experience. */
  readonly slot?: ReactNode | ((props: ExperienceProps) => ReactNode);
  /** Theme for the built-in UI (`"auto"` follows `prefers-color-scheme`). Default `"auto"`. */
  readonly theme?: ExperienceTheme;
  /** Presentation mode for the built-in UI. Default `"card"`. */
  readonly presentation?: ExperiencePresentation;
  /** Screen placement for the built-in UI. */
  readonly placement?: ExperiencePlacement;
  /** Animation preference for the built-in UI. Default `"auto"`. */
  readonly animation?: ExperienceAnimation;
  /** Minimum visible duration in ms once opened, preventing flash. Default `400`. */
  readonly minVisibleMs?: number;
  /** Copy overrides for the built-in UI. */
  readonly messages?: ExperienceMessages;
  /** Custom action buttons appended to the built-in UI. */
  readonly actions?: readonly ExperienceCustomAction[];
  /** Optional CSP nonce applied to injected styles. */
  readonly nonce?: string;
  /** Fallback when a custom `experience` throws: `"default"` or `"none"`. Default `"default"`. */
  readonly errorFallback?: "default" | "none";
}

const THEMES = new Set<ExperienceTheme>(["light", "dark", "auto"]);
const PRESENTATIONS = new Set<ExperiencePresentation>(["card", "banner", "overlay"]);
const PLACEMENTS = new Set<ExperiencePlacement>([
  "top",
  "bottom",
  "top-right",
  "bottom-right",
  "bottom-left",
  "top-left",
  "center",
]);
const ANIMATIONS = new Set<ExperienceAnimation>(["auto", "none"]);
const MAX_TIMER_MS = 2_147_483_647;

const WakeItContext = createContext<WakeIt | null>(null);
const EMPTY_HOSTS: ReadonlySet<WakeIt> = new Set<WakeIt>();
const WakeItHostContext = createContext<ReadonlySet<WakeIt>>(EMPTY_HOSTS);

function isComponentLike(value: unknown): value is ComponentType<ExperienceProps> {
  return typeof value === "function" || (typeof value === "object" && value !== null);
}

function assertClient(client: unknown): asserts client is WakeIt {
  if (
    typeof client !== "object" ||
    client === null ||
    typeof (client as Partial<WakeIt>).subscribe !== "function" ||
    typeof (client as Partial<WakeIt>).getReadiness !== "function" ||
    typeof (client as Partial<WakeIt>).getOperations !== "function" ||
    typeof (client as Partial<WakeIt>).execute !== "function" ||
    typeof (client as Partial<WakeIt>).ensureReady !== "function" ||
    typeof (client as Partial<WakeIt>).cancel !== "function"
  ) {
    throw new Error("WakeItProvider requires a valid `client` created with `createWakeIt`.");
  }
}

function validateProps(props: WakeItProviderProps): void {
  assertClient(props.client);
  if (
    props.experience !== undefined &&
    props.experience !== false &&
    !isComponentLike(props.experience)
  ) {
    throw new Error("Invalid WakeItProvider prop: `experience` must be a component or `false`.");
  }
  if (props.theme !== undefined && !THEMES.has(props.theme)) {
    throw new Error('Invalid WakeItProvider prop: `theme` must be "light", "dark", or "auto".');
  }
  if (props.presentation !== undefined && !PRESENTATIONS.has(props.presentation)) {
    throw new Error(
      'Invalid WakeItProvider prop: `presentation` must be "card", "banner", or "overlay".',
    );
  }
  if (props.placement !== undefined && !PLACEMENTS.has(props.placement)) {
    throw new Error("Invalid WakeItProvider prop: `placement` is not a supported position.");
  }
  if (props.animation !== undefined && !ANIMATIONS.has(props.animation)) {
    throw new Error('Invalid WakeItProvider prop: `animation` must be "auto" or "none".');
  }
  if (
    props.minVisibleMs !== undefined &&
    (typeof props.minVisibleMs !== "number" ||
      !Number.isFinite(props.minVisibleMs) ||
      props.minVisibleMs < 0 ||
      props.minVisibleMs > MAX_TIMER_MS)
  ) {
    throw new Error(
      "Invalid WakeItProvider prop: `minVisibleMs` must be a finite number between 0 and 2147483647.",
    );
  }
  if (
    props.errorFallback !== undefined &&
    props.errorFallback !== "default" &&
    props.errorFallback !== "none"
  ) {
    throw new Error('Invalid WakeItProvider prop: `errorFallback` must be "default" or "none".');
  }
  if (props.actions !== undefined) {
    if (!Array.isArray(props.actions)) {
      throw new Error("Invalid WakeItProvider prop: `actions` must be an array.");
    }
    for (const action of props.actions as readonly unknown[]) {
      const candidate = action as Partial<ExperienceCustomAction> | null;
      if (
        typeof candidate !== "object" ||
        candidate === null ||
        typeof candidate.label !== "string" ||
        candidate.label === "" ||
        typeof candidate.onClick !== "function"
      ) {
        throw new Error(
          "Invalid WakeItProvider prop: each action must have a non-empty `label` and `onClick` function.",
        );
      }
    }
  }
}

function defaultPlacementFor(presentation: ExperiencePresentation): ExperiencePlacement {
  if (presentation === "banner") return "top";
  if (presentation === "overlay") return "center";
  return "bottom-right";
}

const getServerSnapshot = () => HIDDEN_EXPERIENCE_SNAPSHOT;

function ExperienceHost({
  client,
  experience,
  slot,
  theme = "auto",
  presentation = "card",
  placement,
  animation = "auto",
  minVisibleMs = DEFAULT_MIN_VISIBLE_MS,
  messages,
  actions,
  nonce,
  errorFallback = "default",
}: Omit<WakeItProviderProps, "children">): ReactElement | null {
  const controller = useMemo(
    () => createExperienceController(client, { minVisibleMs }),
    [client, minVisibleMs],
  );
  const snapshot = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    getServerSnapshot,
  );

  if (!snapshot.visible) return null;

  const experienceProps: ExperienceProps = {
    phase: snapshot.phase,
    readiness: snapshot.readiness,
    operations: snapshot.operations,
    actions: controller.actions,
  };

  const resolvedPlacement = placement ?? defaultPlacementFor(presentation);
  const defaultElement = createElement(DefaultWaitingExperience, {
    experienceProps,
    mayColdStart: snapshot.mayColdStart,
    failureCode: snapshot.failureCode,
    theme,
    presentation,
    placement: resolvedPlacement,
    animation,
    messages,
    customActions: actions,
    slot,
    nonce,
  });

  if (typeof experience === "function" || (typeof experience === "object" && experience !== null)) {
    return createElement(
      ExperienceErrorBoundary,
      {
        fallback: errorFallback === "none" ? null : defaultElement,
        resetKey: experience,
      },
      createElement(experience, experienceProps),
    );
  }

  return defaultElement;
}

/**
 * Provides a `WakeIt` client to descendant React components and optionally hosts the waiting
 * experience UI.
 *
 * Ownership: the caller creates and owns the `client`. Unmounting the provider or replacing its
 * `client` prop unsubscribes hooks without ever calling `client.dispose()`.
 */
export function WakeItProvider(props: WakeItProviderProps): ReactElement {
  validateProps(props);
  const { client, children, experience, ...rest } = props;
  const activeHosts = useContext(WakeItHostContext);
  const shouldHost = experience !== false && !activeHosts.has(client);

  const nextHosts = useMemo(() => {
    if (!shouldHost) return activeHosts;
    const next = new Set(activeHosts);
    next.add(client);
    return next;
  }, [activeHosts, client, shouldHost]);

  const content = createElement(
    WakeItContext.Provider,
    { value: client },
    children,
    shouldHost
      ? createElement(ExperienceHost, {
          ...rest,
          client,
          ...(experience === undefined ? {} : { experience }),
        })
      : null,
  );

  if (!shouldHost) return content;
  return createElement(WakeItHostContext.Provider, { value: nextHosts }, content);
}

/** Reads the enclosing `WakeIt` client from context or throws when no provider is mounted. */
export function useWakeItClient(): WakeIt {
  const client = useContext(WakeItContext);
  if (client === null) {
    throw new Error("WakeIt hooks must be used within a <WakeItProvider>.");
  }
  return client;
}
