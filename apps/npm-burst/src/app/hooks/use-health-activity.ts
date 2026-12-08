import { useEffect, useState } from 'react';
import type { HealthActivity } from '@npm-burst/github-data-access';
import { onGetHealthActivity } from '../../server/functions/health-source.telefunc';

export type HealthActivityState =
  | { status: 'idle' | 'loading' | 'error'; activity: null }
  /** `activity` is null when the package has no source data to derive from. */
  | { status: 'ready'; activity: HealthActivity | null };

/**
 * The most recent request, kept across unmounts so coming back to the Health
 * tab with a derived window selected does not fetch the activity again.
 */
let lastRequest: {
  key: string;
  promise: Promise<HealthActivity | null>;
} | null = null;

/**
 * The issue and pull request activity that windows other than the stored
 * 30 days are derived from. Fetched only once `enabled`, since most visits
 * never leave the default window.
 *
 * `version` identifies the health data on screen (its last refresh), so a
 * refresh that brings a new snapshot also brings matching activity.
 */
export function useHealthActivity(
  packageName: string | null,
  version: string | null,
  enabled: boolean
): HealthActivityState {
  const key = packageName === null ? null : `${packageName}\n${version ?? ''}`;
  const [loaded, setLoaded] = useState<{
    key: string;
    state: HealthActivityState;
  } | null>(null);

  useEffect(() => {
    if (!enabled || packageName === null || key === null) return;

    if (lastRequest?.key !== key) {
      lastRequest = { key, promise: onGetHealthActivity(packageName) };
    }
    const request = lastRequest;
    let cancelled = false;
    request.promise.then(
      (activity) => {
        if (!cancelled)
          setLoaded({ key, state: { status: 'ready', activity } });
      },
      () => {
        // Drop the failure so selecting the window again retries.
        if (lastRequest === request) lastRequest = null;
        if (!cancelled) {
          setLoaded({ key, state: { status: 'error', activity: null } });
        }
      }
    );
    return () => {
      cancelled = true;
    };
  }, [enabled, packageName, key]);

  if (!enabled) return { status: 'idle', activity: null };
  return loaded?.key === key
    ? loaded.state
    : { status: 'loading', activity: null };
}
