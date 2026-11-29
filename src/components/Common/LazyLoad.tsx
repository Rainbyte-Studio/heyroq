import React, { lazy, Suspense, useEffect, useState, type ComponentType } from 'react';

/**
 * Code-splitting helpers for overlays that are not needed for the first paint
 * (modals, windows, informational pages). Keeping them out of the entry chunk
 * reduces the JavaScript a phone must download and parse before the map appears.
 */

type AnyComponent = ComponentType<any>;

export type PreloadableComponent<T extends AnyComponent> = React.LazyExoticComponent<T> & {
  preload: () => Promise<unknown>;
};

/** React.lazy for a named export, with a preload() hook for idle-time prefetching. */
export function lazyNamed<M extends Record<string, unknown>, K extends keyof M & string>(
  loader: () => Promise<M>,
  exportName: K,
): PreloadableComponent<M[K] & AnyComponent> {
  let pending: Promise<M> | null = null;
  const load = () => {
    if (!pending) {
      pending = loader().catch(error => {
        // Allow a later attempt (for example after connectivity returns).
        pending = null;
        throw error;
      });
    }
    return pending;
  };
  const component = lazy(async () => ({ default: (await load())[exportName] as M[K] & AnyComponent }));
  return Object.assign(component, { preload: load });
}

/**
 * Keeps an always-mounted overlay unloaded until it is opened for the first time,
 * then keeps it mounted so its close animation and focus return still run.
 */
export function useHasOpened(isOpen: boolean): boolean {
  const [hasOpened, setHasOpened] = useState(isOpen);
  useEffect(() => {
    if (isOpen) setHasOpened(true);
  }, [isOpen]);
  return hasOpened || isOpen;
}

/** Prefetches chunks when the browser is idle, so the first open feels instant. */
export function usePrefetchWhenIdle(loaders: Array<() => Promise<unknown>>, enabled = true): void {
  useEffect(() => {
    if (!enabled || typeof window === 'undefined') return;
    const connection = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
    if (connection?.saveData) return;
    const run = () => {
      for (const load of loaders) load().catch(() => undefined);
    };
    const idle = (window as Window & { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number })
      .requestIdleCallback;
    if (idle) {
      const handle = idle(run, { timeout: 5000 });
      return () => (window as Window & { cancelIdleCallback?: (h: number) => void }).cancelIdleCallback?.(handle);
    }
    const timer = window.setTimeout(run, 3000);
    return () => window.clearTimeout(timer);
    // Loaders are module-level constants.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled]);
}

type BoundaryProps = React.PropsWithChildren<{ label: string; onDismiss?: () => void }>;

/**
 * Shown if a split chunk cannot be fetched, typically when a new version was
 * published while this tab was open and the old chunk file no longer exists.
 */
export class LazyLoadBoundary extends React.Component<BoundaryProps, { failed: boolean }> {
  declare readonly props: BoundaryProps;
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="fixed bottom-4 right-4 z-[200] max-w-xs rounded-xl bg-white p-4 text-sm text-slate-900 shadow-lg">
        <p role="alert">{this.props.label} could not load. A newer version may be available.</p>
        <div className="mt-3 flex gap-2">
          <button
            type="button"
            className="rounded-lg bg-[#B95318] px-3 py-1.5 font-semibold text-white"
            onClick={() => window.location.reload()}
          >
            Refresh
          </button>
          {this.props.onDismiss && (
            <button type="button" className="rounded-lg px-3 py-1.5" onClick={this.props.onDismiss}>
              Dismiss
            </button>
          )}
        </div>
      </div>
    );
  }
}

/** Error boundary plus an invisible Suspense fallback for a lazily loaded overlay. */
export function LazyOverlay({ label, onDismiss, children }: BoundaryProps) {
  return (
    <LazyLoadBoundary label={label} onDismiss={onDismiss}>
      <Suspense fallback={<span role="status" className="sr-only">Loading {label}…</span>}>{children}</Suspense>
    </LazyLoadBoundary>
  );
}
