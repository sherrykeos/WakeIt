import {
  useEffect,
  useId,
  useRef,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
} from "react";
import { selectCopy } from "../experience/copy";
import type {
  ExperienceAnimation,
  ExperienceCustomAction,
  ExperienceMessageContext,
  ExperienceMessages,
  ExperiencePlacement,
  ExperiencePresentation,
  ExperienceProps,
  ExperienceTheme,
  FailureCode,
} from "../experience/types";
import { ExperienceErrorBoundary } from "./boundary";
import { useWakeItStyles } from "./styles";

export interface DefaultWaitingExperienceProps {
  readonly experienceProps: ExperienceProps;
  readonly mayColdStart: boolean;
  readonly failureCode: FailureCode | undefined;
  readonly theme: ExperienceTheme;
  readonly presentation: ExperiencePresentation;
  readonly placement: ExperiencePlacement;
  readonly animation: ExperienceAnimation;
  readonly messages?: ExperienceMessages | undefined;
  readonly customActions?: readonly ExperienceCustomAction[] | undefined;
  readonly slot?: ReactNode | ((props: ExperienceProps) => ReactNode);
  readonly nonce?: string | undefined;
}

function getFocusable(container: HTMLElement): HTMLElement[] {
  const nodes = container.querySelectorAll<HTMLElement>(
    'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
  );
  return [...nodes];
}

function resolveText(
  override: string | ((ctx: ExperienceMessageContext) => string) | undefined,
  fallback: string,
  context: ExperienceMessageContext,
): string {
  if (typeof override === "function") return override(context);
  return override ?? fallback;
}

function SlotRenderer({
  slot,
  experienceProps,
}: {
  readonly slot: ReactNode | ((props: ExperienceProps) => ReactNode);
  readonly experienceProps: ExperienceProps;
}): ReactElement {
  return (
    <div className="wakeit-slot">{typeof slot === "function" ? slot(experienceProps) : slot}</div>
  );
}

export function DefaultWaitingExperience({
  experienceProps,
  mayColdStart,
  failureCode,
  theme,
  presentation,
  placement,
  animation,
  messages,
  customActions,
  slot,
  nonce,
}: DefaultWaitingExperienceProps): ReactElement {
  useWakeItStyles(nonce);

  const titleId = useId();
  const descId = useId();
  const surfaceRef = useRef<HTMLElement | null>(null);
  const isOverlay = presentation === "overlay";

  const { phase, readiness, operations, actions } = experienceProps;

  useEffect(() => {
    if (!isOverlay || typeof document === "undefined") return undefined;
    const previousFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const surface = surfaceRef.current;
    if (surface !== null) {
      const focusables = getFocusable(surface);
      (focusables[0] ?? surface).focus();
    }
    return () => {
      if (previousFocus !== null && previousFocus.isConnected) {
        previousFocus.focus();
      }
    };
  }, [isOverlay]);

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if (!isOverlay) return;
    if (event.key === "Escape") {
      event.stopPropagation();
      actions.dismiss();
      return;
    }
    if (event.key !== "Tab" || surfaceRef.current === null) return;
    const focusables = getFocusable(surfaceRef.current);
    if (focusables.length === 0) {
      event.preventDefault();
      return;
    }
    const first = focusables[0] as HTMLElement;
    const last = focusables[focusables.length - 1] as HTMLElement;
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  const copy = selectCopy({
    phase,
    readiness,
    operations,
    mayColdStart,
    failureCode,
  });
  const messageContext: ExperienceMessageContext = { phase, readiness, operations };
  const title = resolveText(messages?.title, copy.title, messageContext);
  const description = resolveText(messages?.description, copy.description, messageContext);

  const cancellableOps = operations.filter((op) => op.cancellable);
  const hasCancellable = phase !== "readiness-failed" && cancellableOps.length > 0;
  const allCancelRequested = hasCancellable && cancellableOps.every((op) => op.cancelRequested);
  const isCheckingAgain = phase === "readiness-failed" && readiness?.status === "checking";

  const slotContent =
    slot === undefined ? null : (
      <ExperienceErrorBoundary fallback={null}>
        <SlotRenderer slot={slot} experienceProps={experienceProps} />
      </ExperienceErrorBoundary>
    );

  const surface = (
    <section
      ref={surfaceRef}
      className="wakeit-surface"
      role={isOverlay ? "dialog" : phase === "readiness-failed" ? "alert" : "status"}
      aria-modal={isOverlay ? "true" : undefined}
      aria-live={isOverlay ? undefined : phase === "readiness-failed" ? "assertive" : "polite"}
      aria-atomic={isOverlay ? undefined : "true"}
      aria-labelledby={titleId}
      aria-describedby={descId}
      tabIndex={isOverlay ? -1 : undefined}
      onKeyDown={handleKeyDown}
    >
      <div className="wakeit-header">
        <span className="wakeit-indicator" aria-hidden="true" />
        <div>
          <h2 id={titleId} className="wakeit-title">
            {title}
          </h2>
          <p id={descId} className="wakeit-description">
            {description}
          </p>
        </div>
      </div>

      {copy.cancelNote !== undefined && <p className="wakeit-note">{copy.cancelNote}</p>}
      {operations.length > 1 && (
        <p className="wakeit-note">{`${operations.length} operations in progress`}</p>
      )}

      {slotContent}

      <div className="wakeit-actions">
        {customActions?.map((custom, index) => (
          <button
            key={`${custom.label}-${index}`}
            type="button"
            className="wakeit-button"
            onClick={() => custom.onClick(experienceProps)}
          >
            {custom.label}
          </button>
        ))}

        {phase === "readiness-failed" && (
          <button
            type="button"
            className="wakeit-button wakeit-button-primary"
            disabled={isCheckingAgain}
            onClick={() => void actions.checkBackend()}
          >
            {isCheckingAgain ? "Checking…" : (messages?.checkAgainLabel ?? "Check again")}
          </button>
        )}

        {hasCancellable && (
          <button
            type="button"
            className="wakeit-button"
            disabled={allCancelRequested}
            onClick={() => actions.cancel()}
          >
            {messages?.cancelLabel ?? "Cancel"}
          </button>
        )}

        <button type="button" className="wakeit-button" onClick={() => actions.dismiss()}>
          {messages?.dismissLabel ?? "Dismiss"}
        </button>
      </div>
    </section>
  );

  return (
    <div
      className="wakeit-root"
      data-wakeit-theme={theme}
      data-wakeit-presentation={presentation}
      data-wakeit-placement={placement}
      data-wakeit-phase={phase}
      data-wakeit-animation={animation}
    >
      {surface}
    </div>
  );
}
