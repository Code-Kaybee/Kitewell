/* eslint-disable react-refresh/only-export-components */
import { Component, Fragment } from "react";
import {
  buildDiagnosticBundle,
  formatDiagnosticBundle,
  globalErrorCollector,
} from "./diagnostics";

/** Retries allowed before the boundary stops offering a retry control. */
export const MAX_BOUNDARY_RETRIES = 2;

const CHUNK_ERROR =
  /failed to fetch dynamically imported module|importing a module script failed|error loading dynamically imported module|loading chunk \d+|chunkloaderror/i;

/** True for the browser messages a stale deployment or offline tab produces. */
export function isChunkLoadError(error) {
  if (!error) return false;
  if (error.name === "ChunkLoadError") return true;
  return CHUNK_ERROR.test(String(error.message ?? error));
}

function safeMessage(error) {
  try {
    return String(error?.message || error || "Unknown error");
  } catch {
    return "Unknown error";
  }
}

/** Static, dependency-free fallback used if a boundary fallback itself fails. */
export function LastResortFallback({ onReload = () => globalThis.location?.reload?.() } = {}) {
  return (
    <div className="info-box info-box--warning" role="alert">
      <p>Kitewell hit an unexpected error and could not show the usual recovery view.</p>
      <button className="btn btn--secondary" type="button" onClick={onReload}>
        Reload the page
      </button>
    </div>
  );
}

/** Catches a failure inside a boundary's own fallback. */
class FallbackGuard extends Component {
  constructor(props) {
    super(props);
    this.state = { failed: false };
  }

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (this.state.failed) return <LastResortFallback onReload={this.props.onReload} />;
    return this.props.children;
  }
}

function BoundaryFallback({
  name,
  error,
  failures,
  diagnostics,
  canRetry,
  copied,
  onRetry,
  onReload,
  onCopy,
}) {
  const chunk = isChunkLoadError(error);
  return (
    <section className="info-box info-box--warning error-boundary" role="alert">
      <span className="eyebrow">Something went wrong</span>
      <p>
        <strong>{name}</strong> could not be displayed. The rest of Kitewell is still running.
      </p>
      <p className="muted">
        {chunk
          ? "This part of the app did not load. You may be offline, or a new version was deployed."
          : safeMessage(error)}
      </p>
      <div className="section__row">
        {chunk ? (
          <button className="btn btn--primary btn--sm" type="button" onClick={onReload}>
            Reload to load the latest version
          </button>
        ) : canRetry ? (
          <>
            <button className="btn btn--primary btn--sm" type="button" onClick={onRetry}>
              Try again
            </button>
            <button className="btn btn--secondary btn--sm" type="button" onClick={onReload}>
              Reload
            </button>
          </>
        ) : (
          <button className="btn btn--primary btn--sm" type="button" onClick={onReload}>
            Reload the page
          </button>
        )}
      </div>
      {!canRetry && !chunk && (
        <p className="muted" role="status">
          This panel failed {failures} times. Reload before trying again so a retry loop cannot start.
        </p>
      )}
      <details>
        <summary>Diagnostics</summary>
        <p className="muted">
          Redacted copy for a bug report. Nothing here is saved automatically.
        </p>
        <textarea
          className="error-boundary__diagnostics"
          readOnly
          rows={12}
          aria-label={`Diagnostics for ${name}`}
          value={diagnostics}
          onFocus={(event) => event.currentTarget.select()}
        />
        <div className="section__row">
          <button className="btn btn--secondary btn--sm" type="button" onClick={onCopy}>
            {copied ? "Copied" : "Copy diagnostics"}
          </button>
          <span role="status" aria-live="polite">{copied}</span>
        </div>
      </details>
    </section>
  );
}

/**
 * Reusable error boundary for the app shell and each Lab panel.
 *
 * A failure renders a contained fallback with a retry control. Retries stop
 * after {@link MAX_BOUNDARY_RETRIES} so a deterministic failure cannot loop.
 * The diagnostic bundle is built once in `componentDidCatch`, redacted, and
 * kept in memory only.
 */
export default class ErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = {
      error: null,
      failures: 0,
      retryKey: 0,
      diagnostics: "",
      copied: "",
    };
    this.retry = this.retry.bind(this);
    this.reload = this.reload.bind(this);
    this.copy = this.copy.bind(this);
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error) {
    let diagnostics = "Diagnostics unavailable.";
    try {
      diagnostics = formatDiagnosticBundle(
        buildDiagnosticBundle({
          componentName: this.props.name || "Kitewell",
          networkId: this.props.networkId ?? null,
          error,
          globalErrors: globalErrorCollector.getEntries(),
        })
      );
    } catch {
      // Keep the fallback itself safe.
    }
    try {
      globalErrorCollector.record("boundary", error, { component: this.props.name || "Kitewell" });
    } catch {
      // Collection is best-effort.
    }
    this.setState((state) => ({ failures: state.failures + 1, diagnostics, copied: "" }));
  }

  retry() {
    if (this.state.failures >= MAX_BOUNDARY_RETRIES) return;
    this.setState((state) => ({
      error: null,
      retryKey: state.retryKey + 1,
      copied: "",
    }));
  }

  reload() {
    try {
      globalThis.location?.reload?.();
    } catch {
      // Nothing else to do if reload is unavailable.
    }
  }

  async copy() {
    try {
      await globalThis.navigator?.clipboard?.writeText(this.state.diagnostics);
      this.setState({ copied: "Copied to clipboard." });
    } catch {
      this.setState({ copied: "Select the text and copy it manually." });
    }
  }

  render() {
    const { error, failures, retryKey, diagnostics, copied } = this.state;
    if (error) {
      return (
        <FallbackGuard onReload={this.reload}>
          <BoundaryFallback
            name={this.props.name || "Kitewell"}
            error={error}
            failures={failures}
            diagnostics={diagnostics}
            canRetry={failures < MAX_BOUNDARY_RETRIES}
            copied={copied}
            onRetry={this.retry}
            onReload={this.reload}
            onCopy={this.copy}
          />
        </FallbackGuard>
      );
    }
    return <Fragment key={retryKey}>{this.props.children}</Fragment>;
  }
}

/** Boundary for one Lab panel; names the panel in the fallback and diagnostics. */
export function PanelBoundary({ name, networkId, children }) {
  return (
    <ErrorBoundary name={`${name} panel`} networkId={networkId}>
      {children}
    </ErrorBoundary>
  );
}

/** Lightweight placeholder shown while a lazily loaded module is fetched. */
export function PanelSkeleton({ label = "panel" }) {
  return (
    <div className="panel-skeleton" role="status" aria-live="polite">
      <span className="spinner" aria-hidden="true" />
      <span>Loading {label}…</span>
    </div>
  );
}
