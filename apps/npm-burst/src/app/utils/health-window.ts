import {
  deriveWindowedMetrics,
  type HealthActivity,
  type HealthMetricSeriesPoint,
  type WindowedHealthMetrics,
} from '@npm-burst/github-data-access';

/** One snapshot as the report reads it, for whichever window is selected. */
export interface HealthReportPoint {
  snapshotDate: string;
  /** Point-in-time values: open and stale counts, backlog age, stars. */
  snapshot: HealthMetricSeriesPoint;
  /** Trailing-window values; null where the window could not be derived. */
  windowed: WindowedHealthMetrics | null;
}

/** The 30-day window is the one every snapshot stores. */
function storedWindow(
  snapshot: HealthMetricSeriesPoint
): WindowedHealthMetrics {
  return {
    issuesOpened: snapshot.issuesOpened30d,
    issuesClosed: snapshot.issuesClosed30d,
    prsOpened: snapshot.prsOpened30d,
    prsMerged: snapshot.prsMerged30d,
    prsClosedUnmerged: snapshot.prsClosedUnmerged30d,
    activeContributors: snapshot.activeContributors30d,
    medianIssueFirstResponseHours: snapshot.medianIssueFirstResponseHours,
    avgIssueCloseHours: snapshot.avgIssueCloseHours,
    medianIssueCloseHours: snapshot.medianIssueCloseHours,
    p95IssueCloseHours: snapshot.p95IssueCloseHours,
    medianPrFirstReviewHours: snapshot.medianPrFirstReviewHours,
    avgPrMergeHours: snapshot.avgPrMergeHours,
    medianPrMergeHours: snapshot.medianPrMergeHours,
    p95PrMergeHours: snapshot.p95PrMergeHours,
  };
}

/**
 * Pair each snapshot with its windowed metrics. 30 days comes straight from
 * the snapshot; any other window is replayed from `activity`, and is null for
 * snapshots that activity cannot reach back to (or while it has not loaded).
 */
export function buildHealthReportPoints(
  snapshots: HealthMetricSeriesPoint[],
  windowDays: number,
  activity: HealthActivity | null
): HealthReportPoint[] {
  return snapshots.map((snapshot) => ({
    snapshotDate: snapshot.snapshotDate,
    snapshot,
    windowed:
      windowDays === 30
        ? storedWindow(snapshot)
        : activity
        ? deriveWindowedMetrics(activity, snapshot.snapshotDate, windowDays)
        : null,
  }));
}
