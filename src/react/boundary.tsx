import { Component, type ReactNode } from "react";

export interface ExperienceErrorBoundaryProps {
  readonly fallback: ReactNode;
  readonly resetKey?: unknown;
  readonly children?: ReactNode;
}

interface BoundaryState {
  readonly hasError: boolean;
}

/**
 * Isolates errors thrown by custom experience components or slots so the host application and
 * tracked operations are never disrupted (FR-X7, AC-C3).
 */
export class ExperienceErrorBoundary extends Component<
  ExperienceErrorBoundaryProps,
  BoundaryState
> {
  override state: BoundaryState = { hasError: false };

  static getDerivedStateFromError(): BoundaryState {
    return { hasError: true };
  }

  override componentDidUpdate(prevProps: ExperienceErrorBoundaryProps): void {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false });
    }
  }

  override render(): ReactNode {
    if (this.state.hasError) return this.props.fallback;
    return this.props.children;
  }
}
