import { isBotActor } from './bots';
import { FULL_FETCH_WINDOW_MS } from './github-health-fetch';
import { hoursBetween, summarizeDurations } from './stats';
import type {
  BotPattern,
  ComputedHealthMetrics,
  FilterConfig,
  GitHubActor,
  HealthActivity,
  IssueActivity,
  IssueInteraction,
  PullRequestActivity,
  RawGitHubHealthData,
  RawIssueNode,
  RawOpenItemCollection,
  RawPullRequestNode,
  WindowedHealthMetrics,
} from './types';

const DAY_IN_MS = 24 * 60 * 60 * 1000;

export function matchesLabelFilter(
  labels: string[],
  filterConfig: FilterConfig | null
): boolean {
  const wanted = filterConfig?.labels;
  if (!wanted || wanted.length === 0) return true;
  return wanted.every((label) => labels.includes(label));
}

export function canonicalizeFilterConfig(
  filterConfig: FilterConfig | null | undefined
): string | null {
  if (!filterConfig) return null;
  const normalized: FilterConfig = {};

  for (const key of Object.keys(filterConfig).sort()) {
    const value = filterConfig[key];
    if (Array.isArray(value)) {
      normalized[key] = [...value].sort();
    } else if (value !== undefined) {
      normalized[key] = value;
    }
  }

  return JSON.stringify(normalized);
}

export function parseFilterConfig(
  raw: string | null | undefined
): FilterConfig | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as FilterConfig;
  } catch {
    return null;
  }
}

function isSamePerson(
  a: GitHubActor | null | undefined,
  b: GitHubActor | null | undefined
): boolean {
  return !!a?.login && !!b?.login && a.login === b.login;
}

/**
 * The first interaction by a human who is not the item's author, or null if
 * nobody has responded yet. Bots and the author's own follow-ups don't count.
 */
export function findFirstHumanResponse(
  item: { author: GitHubActor | null },
  interactions: IssueInteraction[],
  patterns: BotPattern[]
): IssueInteraction | null {
  const sorted = [...interactions].sort((a, b) =>
    a.createdAt.localeCompare(b.createdAt)
  );
  return (
    sorted.find(
      (interaction) =>
        !isBotActor(interaction.author, patterns) &&
        !isSamePerson(interaction.author, item.author)
    ) ?? null
  );
}

export interface OpenItemAgeStats {
  avgHours: number | null;
  p95Hours: number | null;
}

/**
 * Backlog age over a collection fetched oldest-first. When the fetch was
 * truncated the average is unknowable; the unfiltered P95 is still exact as
 * long as its rank from the oldest end falls inside what was fetched.
 */
export function computeOpenItemAges(
  collection: RawOpenItemCollection | undefined,
  filterConfig: FilterConfig | null,
  now: Date
): OpenItemAgeStats {
  if (!collection) return { avgHours: null, p95Hours: null };

  const nowIso = now.toISOString();
  const ages = collection.items
    .filter((item) => matchesLabelFilter(item.labels, filterConfig))
    .map((item) => hoursBetween(item.createdAt, nowIso));

  if (!collection.truncated) {
    const stats = summarizeDurations(ages);
    return { avgHours: stats.avgHours, p95Hours: stats.p95Hours };
  }

  const filtered = filterConfig?.labels && filterConfig.labels.length > 0;
  if (filtered) return { avgHours: null, p95Hours: null };

  // `items` are the oldest `k` of `totalCount`, sorted ascending by createdAt,
  // i.e. descending by age. In an ascending-age sort of all N items the P95
  // sits at 1-based rank ceil(0.95·N); counting from the oldest end that is
  // 0-based index N − ceil(0.95·N).
  const total = collection.totalCount;
  const indexFromOldest = total - Math.ceil(0.95 * total);
  const p95 =
    indexFromOldest >= 0 && indexFromOldest < ages.length
      ? Math.round(ages[indexFromOldest] * 100) / 100
      : null;
  return { avgHours: null, p95Hours: p95 };
}

function toIssueActivity(
  issue: RawIssueNode,
  patterns: BotPattern[]
): IssueActivity {
  return {
    createdAt: issue.createdAt,
    closedAt: issue.closedAt,
    firstResponseAt:
      findFirstHumanResponse(issue, issue.comments, patterns)?.createdAt ??
      null,
  };
}

function toPullRequestActivity(
  pr: RawPullRequestNode,
  patterns: BotPattern[]
): PullRequestActivity {
  return {
    createdAt: pr.createdAt,
    closedAt: pr.closedAt,
    mergedAt: pr.mergedAt,
    firstReviewAt:
      findFirstHumanResponse(pr, pr.reviews, patterns)?.createdAt ?? null,
    contributor: isBotActor(pr.author, patterns)
      ? null
      : pr.author?.login ?? null,
  };
}

/**
 * Reduce a snapshot's raw data to the timestamps windowed metrics are built
 * from, with the label filter and bot patterns already applied. Small enough
 * to ship to the browser, which can then recompute any window it likes.
 */
export function extractHealthActivity(
  rawData: RawGitHubHealthData,
  filterConfig: FilterConfig | null,
  patterns: BotPattern[],
  snapshotDate: string
): HealthActivity {
  return {
    snapshotDate,
    coveredSince: new Date(
      new Date(rawData.fetchedAt).getTime() - FULL_FETCH_WINDOW_MS
    ).toISOString(),
    issues: rawData.repository.issues
      .filter((issue) => matchesLabelFilter(issue.labels, filterConfig))
      .map((issue) => toIssueActivity(issue, patterns)),
    pullRequests: rawData.repository.pullRequests
      .filter((pr) => matchesLabelFilter(pr.labels, filterConfig))
      .map((pr) => toPullRequestActivity(pr, patterns)),
  };
}

/**
 * Every metric that is a count or duration over "the trailing N days", for
 * the window ending at `now`. Events after `now` are ignored, so the same
 * activity can be replayed as of an earlier date.
 */
export function computeWindowedMetrics(
  activity: Pick<HealthActivity, 'issues' | 'pullRequests'>,
  now: Date,
  windowDays: number
): WindowedHealthMetrics {
  const untilMs = now.getTime();
  const sinceMs = untilMs - windowDays * DAY_IN_MS;
  const happenedBy = (iso: string | null): iso is string =>
    iso !== null && new Date(iso).getTime() <= untilMs;
  const inWindow = (iso: string | null): iso is string =>
    happenedBy(iso) && new Date(iso).getTime() >= sinceMs;

  const issuesOpened = activity.issues.filter((i) => inWindow(i.createdAt));
  const issuesClosed = activity.issues.filter((i) => inWindow(i.closedAt));
  const prsOpened = activity.pullRequests.filter((p) => inWindow(p.createdAt));
  const prsMerged = activity.pullRequests.filter((p) => inWindow(p.mergedAt));
  const prsClosedUnmerged = activity.pullRequests.filter(
    (pr) => !pr.mergedAt && inWindow(pr.closedAt)
  );

  const issueClose = summarizeDurations(
    issuesClosed.map((issue) =>
      hoursBetween(issue.createdAt, issue.closedAt as string)
    )
  );
  const prMerge = summarizeDurations(
    prsMerged.map((pr) => hoursBetween(pr.createdAt, pr.mergedAt as string))
  );
  const issueFirstResponse = summarizeDurations(
    issuesOpened.flatMap((issue) =>
      happenedBy(issue.firstResponseAt)
        ? [hoursBetween(issue.createdAt, issue.firstResponseAt)]
        : []
    )
  );
  const prFirstReview = summarizeDurations(
    prsOpened.flatMap((pr) =>
      happenedBy(pr.firstReviewAt)
        ? [hoursBetween(pr.createdAt, pr.firstReviewAt)]
        : []
    )
  );

  const contributors = new Set(
    prsMerged.flatMap((pr) => (pr.contributor ? [pr.contributor] : []))
  );

  return {
    issuesOpened: issuesOpened.length,
    issuesClosed: issuesClosed.length,
    prsOpened: prsOpened.length,
    prsMerged: prsMerged.length,
    prsClosedUnmerged: prsClosedUnmerged.length,
    activeContributors: contributors.size,
    medianIssueFirstResponseHours: issueFirstResponse.medianHours,
    avgIssueCloseHours: issueClose.avgHours,
    medianIssueCloseHours: issueClose.medianHours,
    p95IssueCloseHours: issueClose.p95Hours,
    medianPrFirstReviewHours: prFirstReview.medianHours,
    avgPrMergeHours: prMerge.avgHours,
    medianPrMergeHours: prMerge.medianHours,
    p95PrMergeHours: prMerge.p95Hours,
  };
}

/** The instant a snapshot dated `snapshotDate` is taken to describe. */
export function endOfSnapshotDay(snapshotDate: string): Date {
  return new Date(`${snapshotDate}T23:59:59.000Z`);
}

/**
 * Windowed metrics as of an earlier (or the same) snapshot date, replayed
 * from `activity`. Null when the activity cannot answer: the date is after
 * the snapshot it came from, or the window starts before its coverage.
 *
 * A replay sees items as they are now, so one reopened or relabelled since
 * that date can differ from what a snapshot taken then would have counted.
 */
export function deriveWindowedMetrics(
  activity: HealthActivity,
  snapshotDate: string,
  windowDays: number
): WindowedHealthMetrics | null {
  if (snapshotDate > activity.snapshotDate) return null;
  const now = endOfSnapshotDay(snapshotDate);
  const windowStartMs = now.getTime() - windowDays * DAY_IN_MS;
  if (windowStartMs < new Date(activity.coveredSince).getTime()) return null;
  return computeWindowedMetrics(activity, now, windowDays);
}

export function computeHealthMetrics(
  rawData: RawGitHubHealthData,
  filterConfig: FilterConfig | null,
  patterns: BotPattern[],
  now = new Date()
): ComputedHealthMetrics {
  const staleCutoff = now.getTime() - 90 * DAY_IN_MS;

  const issues = rawData.repository.issues.filter((issue) =>
    matchesLabelFilter(issue.labels, filterConfig)
  );
  const prs = rawData.repository.pullRequests.filter((pr) =>
    matchesLabelFilter(pr.labels, filterConfig)
  );

  const windowed = computeWindowedMetrics(
    {
      issues: issues.map((issue) => toIssueActivity(issue, patterns)),
      pullRequests: prs.map((pr) => toPullRequestActivity(pr, patterns)),
    },
    now,
    30
  );

  const staleIssuesCount = issues.filter(
    (issue) =>
      !issue.closedAt && new Date(issue.updatedAt).getTime() < staleCutoff
  ).length;
  const stalePrsCount = prs.filter(
    (pr) =>
      !pr.closedAt &&
      !pr.mergedAt &&
      new Date(pr.updatedAt).getTime() < staleCutoff
  ).length;

  const issueAge = computeOpenItemAges(
    rawData.repository.openIssues,
    filterConfig,
    now
  );
  const prAge = computeOpenItemAges(
    rawData.repository.openPullRequests,
    filterConfig,
    now
  );

  return {
    issuesOpened30d: windowed.issuesOpened,
    issuesClosed30d: windowed.issuesClosed,
    prsOpened30d: windowed.prsOpened,
    prsMerged30d: windowed.prsMerged,
    prsClosedUnmerged30d: windowed.prsClosedUnmerged,
    medianIssueFirstResponseHours: windowed.medianIssueFirstResponseHours,
    medianIssueCloseHours: windowed.medianIssueCloseHours,
    medianPrFirstReviewHours: windowed.medianPrFirstReviewHours,
    medianPrMergeHours: windowed.medianPrMergeHours,
    activeContributors30d: windowed.activeContributors,
    staleIssuesCount,
    stalePrsCount,
    openIssuesCount: 0,
    openPullRequestsCount: 0,
    starsCount: 0,
    avgIssueCloseHours: windowed.avgIssueCloseHours,
    p95IssueCloseHours: windowed.p95IssueCloseHours,
    avgPrMergeHours: windowed.avgPrMergeHours,
    p95PrMergeHours: windowed.p95PrMergeHours,
    avgIssueAgeHours: issueAge.avgHours,
    p95IssueAgeHours: issueAge.p95Hours,
    avgPrAgeHours: prAge.avgHours,
    p95PrAgeHours: prAge.p95Hours,
  };
}
