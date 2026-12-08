import { getContext } from 'telefunc';
import type { HealthActivity } from '@npm-burst/github-data-access';
import type {
  HealthMetricKey,
  HealthWindowDays,
  MetricSourceData,
} from '../github-health';
import { getDb } from '../db';
import { getDevGitHubPat, isDevMode } from '../env';
import {
  getFixtureHealthActivity,
  getFixtureMetricSource,
  getPackageHealthActivity,
  getPackageMetricSource,
} from '../github-health';

export type { HealthMetricKey, HealthWindowDays, MetricSourceData };

export async function onGetHealthMetricSource(
  packageName: string,
  metricKey: HealthMetricKey,
  windowDays: HealthWindowDays = 30
): Promise<MetricSourceData | null> {
  const { env } = getContext();

  if (isDevMode(env)) {
    return getFixtureMetricSource(packageName, metricKey);
  }

  const db = getDb(env);
  return getPackageMetricSource(
    db,
    packageName,
    metricKey,
    windowDays === 7 ? 7 : 30
  );
}

/**
 * The latest snapshot's issue and pull request timestamps. The Health tab
 * derives its 7-day metrics from this in the browser; only the 30-day ones
 * are stored.
 */
export async function onGetHealthActivity(
  packageName: string
): Promise<HealthActivity | null> {
  const { env } = getContext();

  // Same switch as `onGetHealthMetrics`, so the activity always describes
  // the snapshots it is replayed against.
  if (isDevMode(env) && !getDevGitHubPat(env)) {
    return getFixtureHealthActivity(packageName);
  }

  return getPackageHealthActivity(getDb(env), packageName);
}
