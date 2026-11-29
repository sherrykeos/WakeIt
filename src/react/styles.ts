import { useEffect } from "react";

const STYLE_ATTR = "data-wakeit-styles";

const WAKEIT_CSS = `
.wakeit-root {
  --wakeit-bg: #ffffff;
  --wakeit-fg: #111827;
  --wakeit-muted: #4b5563;
  --wakeit-border: #e5e7eb;
  --wakeit-accent: #2563eb;
  --wakeit-accent-fg: #ffffff;
  --wakeit-danger: #b91c1c;
  --wakeit-shadow: 0 12px 32px rgba(15, 23, 42, 0.14);
  --wakeit-radius: 12px;
  --wakeit-z-index: 9999;
  --wakeit-font: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  position: fixed;
  z-index: var(--wakeit-z-index);
  font-family: var(--wakeit-font);
  color: var(--wakeit-fg);
  box-sizing: border-box;
}
.wakeit-root *, .wakeit-root *::before, .wakeit-root *::after {
  box-sizing: border-box;
}
.wakeit-root[data-wakeit-theme="dark"] {
  --wakeit-bg: #111827;
  --wakeit-fg: #f9fafb;
  --wakeit-muted: #d1d5db;
  --wakeit-border: #374151;
  --wakeit-accent: #60a5fa;
  --wakeit-accent-fg: #0b1120;
  --wakeit-danger: #f87171;
  --wakeit-shadow: 0 12px 32px rgba(0, 0, 0, 0.45);
}
@media (prefers-color-scheme: dark) {
  .wakeit-root[data-wakeit-theme="auto"] {
    --wakeit-bg: #111827;
    --wakeit-fg: #f9fafb;
    --wakeit-muted: #d1d5db;
    --wakeit-border: #374151;
    --wakeit-accent: #60a5fa;
    --wakeit-accent-fg: #0b1120;
    --wakeit-danger: #f87171;
    --wakeit-shadow: 0 12px 32px rgba(0, 0, 0, 0.45);
  }
}
.wakeit-root[data-wakeit-presentation="card"] {
  width: min(24rem, calc(100vw - 2rem));
}
.wakeit-root[data-wakeit-placement="bottom-right"] { right: 1rem; bottom: 1rem; }
.wakeit-root[data-wakeit-placement="bottom-left"] { left: 1rem; bottom: 1rem; }
.wakeit-root[data-wakeit-placement="top-right"] { right: 1rem; top: 1rem; }
.wakeit-root[data-wakeit-placement="top-left"] { left: 1rem; top: 1rem; }
.wakeit-root[data-wakeit-placement="top"] { left: 1rem; right: 1rem; top: 1rem; }
.wakeit-root[data-wakeit-placement="bottom"] { left: 1rem; right: 1rem; bottom: 1rem; }
.wakeit-root[data-wakeit-placement="center"] {
  left: 50%;
  top: 50%;
  transform: translate(-50%, -50%);
}
.wakeit-root[data-wakeit-presentation="banner"] {
  width: auto;
  max-width: 64rem;
  margin-inline: auto;
}
.wakeit-root[data-wakeit-presentation="overlay"] {
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1rem;
  background: rgba(15, 23, 42, 0.48);
  transform: none;
}
.wakeit-surface {
  background: var(--wakeit-bg);
  color: var(--wakeit-fg);
  border: 1px solid var(--wakeit-border);
  border-radius: var(--wakeit-radius);
  box-shadow: var(--wakeit-shadow);
  padding: 0.875rem 1rem;
  display: flex;
  flex-direction: column;
  gap: 0.625rem;
  width: 100%;
  max-width: 100%;
}
.wakeit-root[data-wakeit-presentation="overlay"] .wakeit-surface {
  max-width: min(26rem, 100%);
}
.wakeit-header {
  display: flex;
  align-items: flex-start;
  gap: 0.625rem;
}
.wakeit-indicator {
  flex: 0 0 auto;
  width: 0.875rem;
  height: 0.875rem;
  margin-top: 0.2rem;
  border-radius: 999px;
  border: 2px solid var(--wakeit-border);
  border-top-color: var(--wakeit-accent);
  animation: wakeit-spin 0.85s linear infinite;
}
.wakeit-root[data-wakeit-phase="readiness-failed"] .wakeit-indicator {
  border-color: var(--wakeit-danger);
  animation: none;
}
.wakeit-root[data-wakeit-animation="none"] .wakeit-indicator {
  animation: none;
}
@media (prefers-reduced-motion: reduce) {
  .wakeit-indicator {
    animation: none;
  }
}
@keyframes wakeit-spin {
  to { transform: rotate(360deg); }
}
.wakeit-title {
  margin: 0;
  font-size: 0.9375rem;
  font-weight: 600;
  line-height: 1.35;
}
.wakeit-description {
  margin: 0.125rem 0 0;
  font-size: 0.8125rem;
  color: var(--wakeit-muted);
  line-height: 1.45;
}
.wakeit-note {
  margin: 0;
  font-size: 0.75rem;
  color: var(--wakeit-muted);
}
.wakeit-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  justify-content: flex-end;
}
.wakeit-button {
  appearance: none;
  font: inherit;
  font-size: 0.8125rem;
  font-weight: 500;
  line-height: 1.25;
  padding: 0.375rem 0.75rem;
  border-radius: 8px;
  border: 1px solid var(--wakeit-border);
  background: transparent;
  color: var(--wakeit-fg);
  cursor: pointer;
}
.wakeit-button-primary {
  background: var(--wakeit-accent);
  border-color: var(--wakeit-accent);
  color: var(--wakeit-accent-fg);
}
.wakeit-button:disabled {
  opacity: 0.55;
  cursor: default;
}
.wakeit-button:focus-visible,
.wakeit-surface:focus-visible {
  outline: 2px solid var(--wakeit-accent);
  outline-offset: 2px;
}
@media (max-width: 640px) {
  .wakeit-root[data-wakeit-presentation="card"] {
    left: 0.75rem;
    right: 0.75rem;
    width: auto;
    transform: none;
  }
  .wakeit-root[data-wakeit-presentation="banner"] {
    left: 0.75rem;
    right: 0.75rem;
  }
}
`;

let activeUsers = 0;
let injectedElement: HTMLStyleElement | null = null;

/** Injects scoped default styles into `document.head` only while mounted on the client. */
export function useWakeItStyles(nonce: string | undefined): void {
  useEffect(() => {
    if (typeof document === "undefined" || document.head === null) return undefined;
    activeUsers += 1;
    if (injectedElement === null || !injectedElement.isConnected) {
      const existing = document.head.querySelector(`style[${STYLE_ATTR}="1"]`);
      if (existing instanceof HTMLStyleElement) {
        injectedElement = existing;
      } else {
        const style = document.createElement("style");
        style.setAttribute(STYLE_ATTR, "1");
        if (nonce !== undefined) style.setAttribute("nonce", nonce);
        style.textContent = WAKEIT_CSS;
        document.head.appendChild(style);
        injectedElement = style;
      }
    } else if (nonce !== undefined && injectedElement.getAttribute("nonce") !== nonce) {
      injectedElement.setAttribute("nonce", nonce);
    }

    return () => {
      activeUsers = Math.max(0, activeUsers - 1);
      if (activeUsers === 0 && injectedElement !== null) {
        injectedElement.remove();
        injectedElement = null;
      }
    };
  }, [nonce]);
}
