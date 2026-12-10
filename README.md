# WakeIt

> **Status: in development. Not published.**
> Implemented so far: the framework-free core (`createWakeIt`, readiness probing via
> `ensureReady`/`getReadiness`, operation execution via `execute`/`getOperations`/`cancel`), the
> experience engine (threshold visibility, anti-flicker, evidence-based copy, dismissal, error
> isolation), the React integration (`WakeItProvider`, hooks, and customizable default waiting UI),
> and the optional Axios adapter (`wakeit/axios`). `wrapFetch` is not implemented yet. The
> `wakeit` name is provisional and not reserved on npm.

WakeIt is a backend-agnostic SDK for React apps that detects when a backend is ready (via
configurable HTTP health probes), monitors slow application operations, and renders a customizable,
accessible waiting experience when operations take longer than expected.

## Entry points

| Import         | Purpose                                                      | State       |
| -------------- | ------------------------------------------------------------ | ----------- |
| `wakeit`       | Framework-free core (`createWakeIt`, errors, types)          | Implemented |
| `wakeit/react` | `WakeItProvider`, hooks, default & custom waiting experience | Implemented |
| `wakeit/axios` | Optional Axios adapter (`attachWakeIt`)                      | Implemented |

## Installation & Peer Dependencies

`wakeit` has **zero runtime dependencies**.

- Core (`wakeit`): requires `fetch` and `AbortController` at call time when probing or executing.
- React (`wakeit/react`): requires `react` `^18.0.0 || ^19.0.0` as a peer dependency (`react-dom` is
  not required).
- Axios (`wakeit/axios`): requires `axios` `^1.0.0` as an optional peer dependency.

```bash
pnpm add wakeit react
```

## Quick Start & Default Experience (TypeScript)

Create your `WakeIt` client outside React components and wrap your app in `<WakeItProvider>`. By
default, `<WakeItProvider>` mounts a compact, non-blocking floating status card when any tracked
operation exceeds its threshold:

```tsx
import { createWakeIt, WakeItReadinessError } from "wakeit";
import { WakeItProvider, useOperation, useOperations, useReadiness, useWakeIt } from "wakeit/react";

export const wakeit = createWakeIt({
  backend: {
    health: "https://api.example.com/health",
    mayColdStart: true,
  },
  thresholdMs: 1500,
  groups: {
    reports: { thresholdMs: 2500 },
  },
});

export function App() {
  return (
    <WakeItProvider client={wakeit} theme="auto" presentation="card" placement="bottom-right">
      <StatusPanel />
    </WakeItProvider>
  );
}

function StatusPanel() {
  const { execute, ensureReady, cancel } = useWakeIt();
  const readiness = useReadiness();
  const operations = useOperations();

  async function runReport() {
    try {
      await execute(({ signal }) => fetch("/api/report", { signal }).then((r) => r.json()), {
        readiness: true,
        cancellable: true,
        group: "reports",
      });
    } catch (error) {
      if (error instanceof WakeItReadinessError) {
        return;
      }
      throw error;
    }
  }

  return (
    <div>
      <p>Backend: {readiness.status}</p>
      <button onClick={() => void ensureReady()}>Check readiness</button>
      <button onClick={() => void runReport()}>Run report</button>
      <ul>
        {operations.map((op) => (
          <OperationRow key={op.id} id={op.id} onCancel={cancel} />
        ))}
      </ul>
    </div>
  );
}

function OperationRow({ id, onCancel }: { id: string; onCancel: (id: string) => void }) {
  const op = useOperation(id);
  if (!op) return null;
  return (
    <li>
      {op.id} ({op.stage}, {op.slowness})
      {op.cancellable && <button onClick={() => onCancel(op.id)}>Cancel</button>}
    </li>
  );
}
```

## Thresholds & Anti-Flicker

- **Precedence:** `execute(..., { thresholdMs })` > `groups[group].thresholdMs` >
  `createWakeIt({ thresholdMs })` > `1500` ms default.
- Operations that settle before their threshold never open the waiting experience.
- Once opened, `minVisibleMs` (default `400` ms on `<WakeItProvider>`) keeps the UI visible
  briefly if operations settle immediately afterward, preventing flicker.

## Multiple Operations

- Concurrent operations across groups and thresholds share a single waiting experience.
- Each operation enters the experience independently once its own threshold elapses.
- Settling one operation never closes the experience while another visible operation remains active.
- If a slow operation fails readiness while another operation is still visible, the
  `readiness-failed` state is held until the remaining visible operations finish.

## Cancellation & Dismissal

- **Dismissal (`Dismiss`)** is UI-only: it hides currently visible operations from the waiting
  experience without aborting any signal or cancelling any request. Subsequent operations open the
  experience normally.
- **Cancellation (`Cancel`)** is opt-in per call via `execute(fn, { cancellable: true })`. The
  Cancel button is shown **only** when at least one visible operation is `cancellable`. Clicking
  Cancel calls `client.cancel(id)` (aborting the `AbortSignal` passed to `fn`), displays
  `"Cancellation requested…"`, and keeps the UI open until `fn` actually settles.

## Theme, Presentation & Copy Customization

`<WakeItProvider>` accepts optional presentation props:

- `presentation`: `"card"` (default, non-blocking floating card), `"banner"` (compact top/bottom
  bar), or `"overlay"` (opt-in centered modal dialog).
- `placement`: `"top"`, `"bottom"`, `"top-right"`, `"bottom-right"`, `"bottom-left"`, `"top-left"`,
  or `"center"`.
- `theme`: `"auto"` (default, follows `prefers-color-scheme`), `"light"`, or `"dark"`. Override
  tokens via `--wakeit-bg`, `--wakeit-fg`, `--wakeit-muted`, `--wakeit-border`, `--wakeit-accent`,
  `--wakeit-accent-fg`, `--wakeit-danger`, `--wakeit-shadow`, `--wakeit-radius`, `--wakeit-z-index`,
  and `--wakeit-font`.
- `animation`: `"auto"` (default) or `"none"`.
- `messages`: `{ title?, description?, dismissLabel?, cancelLabel?, checkAgainLabel? }`.
- `actions`: array of `{ label, onClick(props) }` custom buttons.
- `nonce`: optional CSP nonce applied to the injected `<style>` tag (injected only while visible).
- `experience`: pass a custom component to replace the built-in UI completely, or `false` to disable
  waiting UI rendering (hooks-only mode).

## Custom Component Replacement & Optional Mini-Games

WakeIt bundles no mini-games or game engine; you can embed custom widgets or mini-games cleanly
without duplicating core logic:

### Option A: `slot` inside the built-in accessible experience

```tsx
<WakeItProvider
  client={wakeit}
  slot={({ phase, operations }) => (
    <MyOptionalMiniGame active={phase !== "readiness-failed"} count={operations.length} />
  )}
/>
```

### Option B: Full `experience` component replacement

```tsx
import { WakeItProvider, type ExperienceProps } from "wakeit/react";

function CustomWaiting({ phase, readiness, operations, actions }: ExperienceProps) {
  return (
    <aside aria-live="polite">
      <p>
        {phase === "readiness-failed"
          ? `Server unavailable (${readiness?.reason ?? "unknown"}).`
          : `Working on ${operations.length} request(s)…`}
      </p>
      {operations.some((op) => op.cancellable) && (
        <button onClick={() => actions.cancel()}>Cancel</button>
      )}
      {phase === "readiness-failed" && (
        <button onClick={() => void actions.checkBackend()}>Check again</button>
      )}
      <button onClick={() => actions.dismiss()}>Dismiss</button>
    </aside>
  );
}

<WakeItProvider client={wakeit} experience={CustomWaiting} errorFallback="default" />;
```

Both `experience` and `slot` are wrapped in an error boundary (`errorFallback="default" | "none"`),
so UI or mini-game errors never affect running operations or crash the host app.

## Accessibility & Reduced Motion

- **Non-blocking by default:** `"card"` and `"banner"` use `role="status"` (`aria-live="polite"`) or
  `role="alert"` (`aria-live="assertive"` on `readiness-failed`) and **never** steal or trap page
  focus.
- **Opt-in modal `"overlay"`:** uses `role="dialog"` with `aria-modal="true"`, traps `Tab` focus
  within controls, supports `Escape` dismissal, and restores focus to the prior element on close.
- **Reduced motion:** both `@media (prefers-reduced-motion: reduce)` and `animation="none"` disable
  CSS indicator animations.

## React Hooks (`wakeit/react`)

All hooks must be called inside `<WakeItProvider>`:

- `useWakeIt(): WakeIt` — returns the enclosing client (bound closures, stable identity).
- `useReadiness(backend?: string): ReadinessSnapshot` — reactive readiness snapshot for `backend`.
- `useOperations(): readonly OperationSnapshot[]` — reactive list of live operations.
- `useOperation(operationId: string): OperationSnapshot | undefined` — selective single-operation
  subscription that skips re-renders when unrelated operations change.

## Multiple Clients

Mount multiple `<WakeItProvider>` instances (sibling or nested) for independent clients—WakeIt uses
no global singleton. Nested providers referencing the **same** client render only the outermost
experience host.

## Lifecycle & Ownership Rules

- **Explicit application ownership:** Your application creates and owns the `WakeIt` client.
  `<WakeItProvider>` never calls `client.dispose()` on unmount or when its `client` prop changes.
- **Create clients outside render:** Instantiate `createWakeIt(...)` at module scope or in a ref so
  re-renders do not create new clients.
- **Strict Mode safe:** Subscriptions, channel observers, and timers are managed symmetrically and
  cleaned up on unmount.

## SSR & Hydration

- **Zero import/render side effects:** Importing `wakeit` or `wakeit/react`, calling `createWakeIt`,
  and rendering `<WakeItProvider>` and hooks perform no network requests, inject no `<style>` tags,
  start no timers, and access no browser globals.
- **Constant server snapshots:** During `renderToString` and initial hydration, `useReadiness`
  returns `{ backend, status: "unknown", attempts: 0 }`, `useOperations` returns `[]`,
  `useOperation` returns `undefined`, and the experience host renders nothing. After hydration,
  React reconciles immediately to live client state.
- **Where to run probes/requests:** Call `ensureReady()` and `execute()` from event handlers,
  effects, or loaders—never during component render.

## Security & Privacy

- **No telemetry or body inspection:** WakeIt sends requests only to the configured health URL and
  never reads or logs application request/response bodies.
- **No secret leakage in errors or snapshots:** Probe `headers` (validated against CR/LF/NUL
  characters) and health URLs are never included in `ReadinessSnapshot`, `OperationSnapshot`,
  `WakeItConfigError`, or `WakeItReadinessError` (`cause` is intentionally unset).
- **DOM safety:** The default UI uses React JSX text rendering (no `dangerouslySetInnerHTML`) and
  supports an optional CSP `nonce` on injected `<style>` elements.

## Resource Ownership

| Resource                                                          | Owner                          | Cleanup                                                                                  |
| ----------------------------------------------------------------- | ------------------------------ | ---------------------------------------------------------------------------------------- |
| Probe attempt/retry/deadline timers & `online` listener           | Readiness controller           | Released on run end (`ready`, exhausted, last waiter abort, `dispose()`)                 |
| Observed-expiry timer (`unref`'d in Node)                         | Readiness validity             | Armed only while store subscribers > 0; cleared on expiry, 0 subscribers, or `dispose()` |
| Operation `AbortController`, threshold timer & caller-signal link | Operation executor             | Released once on settlement; threshold timers cleared on `dispose()`                     |
| `minVisibleMs` timer & channel observer                           | Experience controller          | Released on timer fire, dismiss, or last unsubscribe                                     |
| Scoped `<style>` tag                                              | Default UI (`useWakeItStyles`) | Reference-counted; removed from `document.head` on last unmount                          |

## Axios Integration (`wakeit/axios`)

Attach WakeIt to an `AxiosInstance` via `attachWakeIt`:

```ts
import axios from "axios";
import { createWakeIt } from "wakeit";
import { attachWakeIt } from "wakeit/axios";

const wakeit = createWakeIt({
  backend: { health: "https://api.example.com/health", mayColdStart: true },
});

const api = axios.create({ baseURL: "https://api.example.com" });

const detach = attachWakeIt(api, wakeit, {
  group: "api",
  readiness: true,
  filter: (config) => config.url !== "/health",
});

// Later, to remove interceptors and release tracking bridges:
detach();
```

`attachWakeIt` is observation-only: it never alters headers, bodies, responses, or Axios errors,
never retries requests, and sets `cancellable: false` (pass Axios's own `signal` per request if you
need request abortion). Note that response interceptors registered earlier that strip `response.config`
(e.g. `res => res.data`) prevent bridge settlement from matching `response.config`.

## Compatibility & Known Limitations

- **Verified locally:** Node.js `v25.2.1` (`.nvmrc` targets `24`), `react@18.3.1` / `react-dom@18.3.1`
  (jsdom + Node SSR), `axios@1.21.1`, ESM/CJS dual exports (`publint`, `attw --profile node16`), and
  real loopback `node:http` server probes.
- **Not verified locally in this workspace:** React 19 runtime execution, real browser engines
  (Chromium/Firefox/Safari via Playwright), and full Next.js/Vite app builds.
- **Environment requirements:** `fetch` is required at call time for readiness probes, and
  `AbortController` is required at call time for `execute` / `ensureReady`. Where `navigator.onLine`
  is absent (Node/SSR), WakeIt assumes online and registers no listeners.
- **Known limitations:** Standalone `ensureReady()` calls are not tracked in `getOperations()`;
  `OperationInfo.elapsedMs` updates on state transitions rather than a 1-second UI tick; hanging
  `fn`s remain tracked until they settle; `wrapFetch` is not implemented yet.

## Development

Requirements: Node.js 24 LTS (see `.nvmrc`) and pnpm 10 (pinned in `package.json`).

```bash
pnpm install        # install from the lockfile
pnpm dev            # build in watch mode
pnpm build          # production build to dist/
pnpm test           # run tests
pnpm test:coverage  # tests with coverage
pnpm typecheck      # tsc --noEmit
pnpm lint           # ESLint, including architecture boundary rules
pnpm format         # Prettier (write)
pnpm format:check   # Prettier (check)
pnpm check:dist     # verify built exports (after build)
pnpm pack:check     # publint + are-the-types-wrong + npm pack contents (after build)
pnpm size           # bundle size (after build)
pnpm verify         # everything CI runs, in order
```

## License

Not yet chosen. A license file will be added once the owner confirms the license.
