import {
  canonicalizeFilterConfig,
  computeOpenItemAges,
  endOfSnapshotDay,
  extractHealthActivity,
  findFirstHumanResponse,
  FULL_FETCH_WINDOW_MS,
  hoursBetween,
  isBotActor,
  matchesLabelFilter,
  parseFilterConfig,
  parseGitHubRepositoryUrl,
  parseNonGitHubRepository,
  summarizeDurations,
  type BotPattern,
  type ExternalRepository,
  type FilterConfig,
  type HealthActivity,
  type HealthMetricSeriesPoint,
  type RawGitHubHealthData,
  type RawOpenItemCollection,
} from '@npm-burst/github-data-access';
import type { Kysely } from 'kysely';
import { decompressJson } from '@npm-burst/shared';
import type { DB } from './db-schema';
import { logExternalFailure } from './external-data';
import {
  getFixtureExternalRepo,
  getFixtureHealthMetrics,
  getFixtureHealthRepo,
  isFixtureGitHubAppInstalled,
} from './fixtures/packages';
import { ensureTrackedPackageMetadata } from './package-metadata';
import { cachedFetch } from './npm-fetch';
import { toIsoTimestamp } from './utils';

export interface ResolvedRepoInfo {
  id: number;
  installationId: number | null;
  owner: string;
  name: string;
  filterConfig: FilterConfig | null;
}

export interface PackageHealthData {
  packageName: string;
  installationConfigured: boolean;
  repo: { owner: string; name: string } | null;
  /**
   * Set when npm lists a repository we cannot track — GitLab, Bitbucket and
   * friends. Distinguishes "nothing to track" from "hosted somewhere we can't
   * read", which need different explanations.
   */
  externalRepo: ExternalRepository | null;
  filterConfig: FilterConfig | null;
  snapshots: HealthMetricSeriesPoint[];
  /** ISO timestamp of the most recent GitHub fetch, or null if never fetched. */
  lastRefreshedAt: string | null;
}

/** One per accordion row on the Health tab; also the key for "view source data". */
export type HealthMetricKey =
  | 'issuesOpened30d'
  | 'issuesClosed30d'
  | 'openCloseRatio'
  | 'openIssuesCount'
  | 'staleIssuesCount'
  | 'issueBacklogAge'
  | 'issueResolutionTime'
  | 'issueFirstResponse'
  | 'prsOpened30d'
  | 'prsMerged30d'
  | 'prsClosedUnmerged30d'
  | 'openPullRequestsCount'
  | 'stalePrsCount'
  | 'prBacklogAge'
  | 'prMergeTime'
  | 'prFirstReview'
  | 'starsCount'
  | 'activeContributors30d';

/** Rows whose value is a count or duration over a trailing window. */
const WINDOWED_METRIC_KEYS: ReadonlySet<HealthMetricKey> = new Set([
  'issuesOpened30d',
  'issuesClosed30d',
  'openCloseRatio',
  'issueResolutionTime',
  'issueFirstResponse',
  'prsOpened30d',
  'prsMerged30d',
  'prsClosedUnmerged30d',
  'prMergeTime',
  'prFirstReview',
  'activeContributors30d',
]);

/** Trailing windows the Health tab can show. 30 is what snapshots store. */
export type HealthWindowDays = 30 | 7;

export interface MetricSourceData {
  metricKey: HealthMetricKey;
  snapshotDate: string;
  /** Trailing window the entries cover; absent on point-in-time metrics. */
  windowDays?: HealthWindowDays;
  repo: { owner: string; name: string };
  summary: Record<string, unknown>;
  entries: Record<string, unknown>[];
}

const DAY_IN_MS = 24 * 60 * 60 * 1000;

function toMetricPoint(row: {
  snapshot_date: string;
  issues_opened_30d: number;
  issues_closed_30d: number;
  prs_opened_30d: number;
  prs_merged_30d: number;
  prs_closed_unmerged_30d: number;
  median_issue_first_response_hours: number | null;
  median_issue_close_hours: number | null;
  median_pr_first_review_hours: number | null;
  median_pr_merge_hours: number | null;
  active_contributors_30d: number;
  stale_issues_count: number;
  stale_prs_count: number;
  open_issues_count: number;
  open_pull_requests_count: number;
  stars_count: number;
  avg_issue_close_hours: number | null;
  p95_issue_close_hours: number | null;
  avg_pr_merge_hours: number | null;
  p95_pr_merge_hours: number | null;
  avg_issue_age_hours: number | null;
  p95_issue_age_hours: number | null;
  avg_pr_age_hours: number | null;
  p95_pr_age_hours: number | null;
}): HealthMetricSeriesPoint {
  return {
    snapshotDate: row.snapshot_date,
    issuesOpened30d: row.issues_opened_30d,
    issuesClosed30d: row.issues_closed_30d,
    prsOpened30d: row.prs_opened_30d,
    prsMerged30d: row.prs_merged_30d,
    prsClosedUnmerged30d: row.prs_closed_unmerged_30d,
    medianIssueFirstResponseHours: row.median_issue_first_response_hours,
    medianIssueCloseHours: row.median_issue_close_hours,
    medianPrFirstReviewHours: row.median_pr_first_review_hours,
    medianPrMergeHours: row.median_pr_merge_hours,
    activeContributors30d: row.active_contributors_30d,
    staleIssuesCount: row.stale_issues_count,
    stalePrsCount: row.stale_prs_count,
    openIssuesCount: row.open_issues_count,
    openPullRequestsCount: row.open_pull_requests_count,
    starsCount: row.stars_count,
    avgIssueCloseHours: row.avg_issue_close_hours,
    p95IssueCloseHours: row.p95_issue_close_hours,
    avgPrMergeHours: row.avg_pr_merge_hours,
    p95PrMergeHours: row.p95_pr_merge_hours,
    avgIssueAgeHours: row.avg_issue_age_hours,
    p95IssueAgeHours: row.p95_issue_age_hours,
    avgPrAgeHours: row.avg_pr_age_hours,
    p95PrAgeHours: row.p95_pr_age_hours,
  };
}

function buildOpenItemSource(
  metricKey: HealthMetricKey,
  snapshotDate: string,
  repo: { owner: string; name: string },
  collection: RawOpenItemCollection | undefined,
  filterConfig: FilterConfig | null,
  now: Date,
  itemPath: 'issues' | 'pull'
): MetricSourceData {
  const repoUrl = `https://github.com/${repo.owner}/${repo.name}`;
  const nowIso = now.toISOString();
  const items = (collection?.items ?? []).filter((item) =>
    matchesLabelFilter(item.labels, filterConfig)
  );
  const ages = computeOpenItemAges(collection, filterConfig, now);
  return {
    metricKey,
    snapshotDate,
    repo,
    summary: {
      count: items.length,
      totalCount: collection?.totalCount ?? 0,
      truncated: collection?.truncated ?? false,
      avgHours: ages.avgHours,
      p95Hours: ages.p95Hours,
    },
    entries: items.map((item) => ({
      ...item,
      ageHours: Math.round(hoursBetween(item.createdAt, nowIso) * 100) / 100,
      url: `${repoUrl}/${itemPath}/${item.number}`,
    })),
  };
}

function buildMetricSourceData(
  metricKey: HealthMetricKey,
  snapshotDate: string,
  repo: { owner: string; name: string },
  rawData: RawGitHubHealthData,
  filterConfig: FilterConfig | null,
  patterns: BotPattern[],
  windowDays: HealthWindowDays
): MetricSourceData {
  const now = endOfSnapshotDay(snapshotDate);
  const sinceMs = now.getTime() - windowDays * DAY_IN_MS;
  const staleCutoff = now.getTime() - 90 * DAY_IN_MS;
  const repoUrl = `https://github.com/${repo.owner}/${repo.name}`;
  const issues = rawData.repository.issues.filter((issue) =>
    matchesLabelFilter(issue.labels, filterConfig)
  );
  const prs = rawData.repository.pullRequests.filter((pr) =>
    matchesLabelFilter(pr.labels, filterConfig)
  );
  const round2 = (value: number) => Math.round(value * 100) / 100;

  switch (metricKey) {
    case 'issuesOpened30d': {
      const entries = issues
        .filter((issue) => new Date(issue.createdAt).getTime() >= sinceMs)
        .map((issue) => ({
          ...issue,
          url: `${repoUrl}/issues/${issue.number}`,
        }));
      return {
        metricKey,
        snapshotDate,
        repo,
        summary: { count: entries.length },
        entries,
      };
    }
    case 'issuesClosed30d': {
      const entries = issues
        .filter(
          (issue) =>
            issue.closedAt && new Date(issue.closedAt).getTime() >= sinceMs
        )
        .map((issue) => ({
          ...issue,
          url: `${repoUrl}/issues/${issue.number}`,
        }));
      return {
        metricKey,
        snapshotDate,
        repo,
        summary: { count: entries.length },
        entries,
      };
    }
    case 'openCloseRatio': {
      const opened = issues.filter(
        (issue) => new Date(issue.createdAt).getTime() >= sinceMs
      );
      const closed = issues.filter(
        (issue) =>
          issue.closedAt && new Date(issue.closedAt).getTime() >= sinceMs
      );
      return {
        metricKey,
        snapshotDate,
        repo,
        summary: {
          issuesOpened: opened.length,
          issuesClosed: closed.length,
          ratio:
            opened.length > 0
              ? Number((closed.length / opened.length).toFixed(2))
              : null,
        },
        entries: [
          ...opened.map((issue) => ({
            group: 'opened',
            ...issue,
            url: `${repoUrl}/issues/${issue.number}`,
          })),
          ...closed.map((issue) => ({
            group: 'closed',
            ...issue,
            url: `${repoUrl}/issues/${issue.number}`,
          })),
        ],
      };
    }
    case 'prsOpened30d': {
      const entries = prs
        .filter((pr) => new Date(pr.createdAt).getTime() >= sinceMs)
        .map((pr) => ({
          ...pr,
          url: `${repoUrl}/pull/${pr.number}`,
        }));
      return {
        metricKey,
        snapshotDate,
        repo,
        summary: { count: entries.length },
        entries,
      };
    }
    case 'prsMerged30d': {
      const entries = prs
        .filter(
          (pr) => pr.mergedAt && new Date(pr.mergedAt).getTime() >= sinceMs
        )
        .map((pr) => ({
          ...pr,
          url: `${repoUrl}/pull/${pr.number}`,
        }));
      return {
        metricKey,
        snapshotDate,
        repo,
        summary: { count: entries.length },
        entries,
      };
    }
    case 'prsClosedUnmerged30d': {
      const entries = prs
        .filter(
          (pr) =>
            pr.closedAt &&
            !pr.mergedAt &&
            new Date(pr.closedAt).getTime() >= sinceMs
        )
        .map((pr) => ({
          ...pr,
          url: `${repoUrl}/pull/${pr.number}`,
        }));
      return {
        metricKey,
        snapshotDate,
        repo,
        summary: { count: entries.length },
        entries,
      };
    }
    case 'staleIssuesCount': {
      const entries = issues
        .filter(
          (issue) =>
            !issue.closedAt && new Date(issue.updatedAt).getTime() < staleCutoff
        )
        .map((issue) => ({
          ...issue,
          url: `${repoUrl}/issues/${issue.number}`,
        }));
      return {
        metricKey,
        snapshotDate,
        repo,
        summary: { count: entries.length },
        entries,
      };
    }
    case 'stalePrsCount': {
      const entries = prs
        .filter(
          (pr) =>
            !pr.closedAt &&
            !pr.mergedAt &&
            new Date(pr.updatedAt).getTime() < staleCutoff
        )
        .map((pr) => ({
          ...pr,
          url: `${repoUrl}/pull/${pr.number}`,
        }));
      return {
        metricKey,
        snapshotDate,
        repo,
        summary: { count: entries.length },
        entries,
      };
    }
    case 'issueBacklogAge':
      return buildOpenItemSource(
        metricKey,
        snapshotDate,
        repo,
        rawData.repository.openIssues,
        filterConfig,
        now,
        'issues'
      );
    case 'prBacklogAge':
      return buildOpenItemSource(
        metricKey,
        snapshotDate,
        repo,
        rawData.repository.openPullRequests,
        filterConfig,
        now,
        'pull'
      );
    case 'issueResolutionTime': {
      const entries = issues
        .filter(
          (issue) =>
            issue.closedAt && new Date(issue.closedAt).getTime() >= sinceMs
        )
        .map((issue) => ({
          ...issue,
          hours: round2(
            hoursBetween(issue.createdAt, issue.closedAt as string)
          ),
          url: `${repoUrl}/issues/${issue.number}`,
        }));
      return {
        metricKey,
        snapshotDate,
        repo,
        summary: {
          count: entries.length,
          ...summarizeDurations(entries.map((entry) => entry.hours)),
        },
        entries,
      };
    }
    case 'prMergeTime': {
      const entries = prs
        .filter(
          (pr) => pr.mergedAt && new Date(pr.mergedAt).getTime() >= sinceMs
        )
        .map((pr) => ({
          ...pr,
          hours: round2(hoursBetween(pr.createdAt, pr.mergedAt as string)),
          url: `${repoUrl}/pull/${pr.number}`,
        }));
      return {
        metricKey,
        snapshotDate,
        repo,
        summary: {
          count: entries.length,
          ...summarizeDurations(entries.map((entry) => entry.hours)),
        },
        entries,
      };
    }
    case 'issueFirstResponse': {
      const entries = issues
        .filter((issue) => new Date(issue.createdAt).getTime() >= sinceMs)
        .map((issue) => {
          const response = findFirstHumanResponse(
            issue,
            issue.comments,
            patterns
          );
          return {
            ...issue,
            responder: response?.author?.login ?? null,
            respondedAt: response?.createdAt ?? null,
            hours: response
              ? round2(hoursBetween(issue.createdAt, response.createdAt))
              : null,
            url: `${repoUrl}/issues/${issue.number}`,
          };
        });
      const responded = entries.filter(
        (entry): entry is typeof entry & { hours: number } =>
          entry.hours !== null
      );
      return {
        metricKey,
        snapshotDate,
        repo,
        summary: {
          count: entries.length,
          responded: responded.length,
          medianHours: summarizeDurations(responded.map((entry) => entry.hours))
            .medianHours,
        },
        entries,
      };
    }
    case 'prFirstReview': {
      const entries = prs
        .filter((pr) => new Date(pr.createdAt).getTime() >= sinceMs)
        .map((pr) => {
          const review = findFirstHumanResponse(pr, pr.reviews, patterns);
          return {
            ...pr,
            responder: review?.author?.login ?? null,
            respondedAt: review?.createdAt ?? null,
            hours: review
              ? round2(hoursBetween(pr.createdAt, review.createdAt))
              : null,
            url: `${repoUrl}/pull/${pr.number}`,
          };
        });
      const responded = entries.filter(
        (entry): entry is typeof entry & { hours: number } =>
          entry.hours !== null
      );
      return {
        metricKey,
        snapshotDate,
        repo,
        summary: {
          count: entries.length,
          responded: responded.length,
          medianHours: summarizeDurations(responded.map((entry) => entry.hours))
            .medianHours,
        },
        entries,
      };
    }
    case 'activeContributors30d': {
      const mergedPrs = new Map<string, number>();
      for (const pr of prs) {
        if (!pr.mergedAt || new Date(pr.mergedAt).getTime() < sinceMs) continue;
        if (isBotActor(pr.author, patterns)) continue;
        const login = pr.author?.login as string;
        mergedPrs.set(login, (mergedPrs.get(login) ?? 0) + 1);
      }
      const entries = Array.from(mergedPrs, ([login, count]) => ({
        login,
        mergedPrs: count,
        url: `https://github.com/${login}`,
      })).sort((a, b) => b.mergedPrs - a.mergedPrs);
      return {
        metricKey,
        snapshotDate,
        repo,
        summary: { count: entries.length },
        entries,
      };
    }
    case 'openIssuesCount':
    case 'openPullRequestsCount':
    case 'starsCount':
      // Served from the metrics row by getPackageMetricSource; raw_data
      // carries nothing for them.
      return { metricKey, snapshotDate, repo, summary: {}, entries: [] };
  }
}

async function getExistingRepoForPackage(
  db: Kysely<DB>,
  packageName: string
): Promise<ResolvedRepoInfo | null> {
  const row = await db
    .selectFrom('github_repo_packages as grp')
    .innerJoin('github_repos as gr', 'gr.id', 'grp.repo_id')
    .select([
      'gr.id as id',
      'gr.installation_id as installation_id',
      'gr.owner as owner',
      'gr.name as name',
      'grp.filter_config as filter_config',
    ])
    .where('grp.package_name', '=', packageName)
    .orderBy('grp.is_maintainer_override', 'desc')
    .$narrowType<{ id: number }>()
    .executeTakeFirst();

  if (!row) return null;
  return {
    id: row.id,
    installationId: row.installation_id,
    owner: row.owner,
    name: row.name,
    filterConfig: parseFilterConfig(row.filter_config),
  };
}

export async function ensureGitHubRepoForPackage(
  db: Kysely<DB>,
  packageName: string
): Promise<ResolvedRepoInfo | null> {
  const existing = await getExistingRepoForPackage(db, packageName);
  if (existing) return existing;

  const trackedRow = await db
    .selectFrom('tracked_packages')
    .select('id')
    .where('package_name', '=', packageName)
    .executeTakeFirst();

  let resolvedRepo = trackedRow
    ? (await ensureTrackedPackageMetadata(db, packageName)).githubRepo
    : null;
  if (!resolvedRepo) {
    let body: string;
    try {
      body = await cachedFetch(
        db,
        `https://registry.npmjs.org/${encodeURIComponent(packageName)}`
      );
    } catch (error) {
      logExternalFailure(
        { source: 'npm', operation: 'resolve package GitHub repository' },
        error,
        { packageName }
      );
      return null;
    }

    let repository: unknown = null;
    try {
      repository = (JSON.parse(body) as { repository?: unknown }).repository;
    } catch {
      return null;
    }

    resolvedRepo = parseGitHubRepositoryUrl(repository);
  }

  const parsedRepo = resolvedRepo;
  if (!parsedRepo) return null;

  const installation = await db
    .selectFrom('github_installations')
    .select('id')
    .where('owner', '=', parsedRepo.owner)
    .$narrowType<{ id: number }>()
    .executeTakeFirst();

  await db
    .insertInto('github_repos')
    .values({
      installation_id: installation?.id ?? null,
      owner: parsedRepo.owner,
      name: parsedRepo.name,
    })
    .onConflict((oc) => oc.columns(['owner', 'name']).doNothing())
    .execute();

  const repo = await db
    .selectFrom('github_repos')
    .select(['id', 'installation_id', 'owner', 'name'])
    .where('owner', '=', parsedRepo.owner)
    .where('name', '=', parsedRepo.name)
    .$narrowType<{ id: number }>()
    .executeTakeFirst();

  if (!repo) return null;

  await db
    .insertInto('github_repo_packages')
    .values({
      repo_id: repo.id,
      package_name: packageName,
      filter_config: null,
      is_maintainer_override: 0,
    })
    .onConflict((oc) => oc.columns(['repo_id', 'package_name']).doNothing())
    .execute();

  return {
    id: repo.id,
    installationId: repo.installation_id,
    owner: repo.owner,
    name: repo.name,
    filterConfig: null,
  };
}

/**
 * Read the npm `repository` field for a package that has no GitHub repo, to
 * see whether it points somewhere else. Uses the same cached registry fetch as
 * `ensureGitHubRepoForPackage`, so it adds no network round-trip.
 */
async function getExternalRepository(
  db: Kysely<DB>,
  packageName: string
): Promise<ExternalRepository | null> {
  let body: string;
  try {
    body = await cachedFetch(
      db,
      `https://registry.npmjs.org/${encodeURIComponent(packageName)}`
    );
  } catch {
    return null;
  }

  try {
    const repository = (JSON.parse(body) as { repository?: unknown })
      .repository;
    return parseNonGitHubRepository(repository);
  } catch {
    return null;
  }
}

export async function getPackageHealthData(
  db: Kysely<DB>,
  packageName: string
): Promise<PackageHealthData> {
  const repo = await ensureGitHubRepoForPackage(db, packageName);

  if (!repo) {
    return {
      packageName,
      installationConfigured: false,
      repo: null,
      externalRepo: await getExternalRepository(db, packageName),
      filterConfig: null,
      snapshots: [],
      lastRefreshedAt: null,
    };
  }

  const rows = await db
    .selectFrom('github_health_metrics as ghm')
    .innerJoin('github_health_snapshots as ghs', 'ghs.id', 'ghm.snapshot_id')
    .select([
      'ghm.filter_config as filter_config',
      'ghs.snapshot_date as snapshot_date',
      'ghs.refreshed_at as refreshed_at',
      'ghm.issues_opened_30d as issues_opened_30d',
      'ghm.issues_closed_30d as issues_closed_30d',
      'ghm.prs_opened_30d as prs_opened_30d',
      'ghm.prs_merged_30d as prs_merged_30d',
      'ghm.prs_closed_unmerged_30d as prs_closed_unmerged_30d',
      'ghm.median_issue_first_response_hours as median_issue_first_response_hours',
      'ghm.median_issue_close_hours as median_issue_close_hours',
      'ghm.median_pr_first_review_hours as median_pr_first_review_hours',
      'ghm.median_pr_merge_hours as median_pr_merge_hours',
      'ghm.active_contributors_30d as active_contributors_30d',
      'ghm.stale_issues_count as stale_issues_count',
      'ghm.stale_prs_count as stale_prs_count',
      'ghm.open_issues_count as open_issues_count',
      'ghm.open_pull_requests_count as open_pull_requests_count',
      'ghm.stars_count as stars_count',
      'ghm.avg_issue_close_hours as avg_issue_close_hours',
      'ghm.p95_issue_close_hours as p95_issue_close_hours',
      'ghm.avg_pr_merge_hours as avg_pr_merge_hours',
      'ghm.p95_pr_merge_hours as p95_pr_merge_hours',
      'ghm.avg_issue_age_hours as avg_issue_age_hours',
      'ghm.p95_issue_age_hours as p95_issue_age_hours',
      'ghm.avg_pr_age_hours as avg_pr_age_hours',
      'ghm.p95_pr_age_hours as p95_pr_age_hours',
    ])
    .where('ghm.repo_id', '=', repo.id)
    .orderBy('ghs.snapshot_date', 'asc')
    .execute();

  const wantedFilter = canonicalizeFilterConfig(repo.filterConfig);
  const exactMatch = rows.filter((row) => row.filter_config === wantedFilter);
  const fallback = rows.filter((row) => row.filter_config === null);
  const selected = exactMatch.length > 0 ? exactMatch : fallback;

  const lastRefreshedAt = selected
    .map((row) => toIsoTimestamp(row.refreshed_at))
    .filter((value): value is string => value !== null)
    .reduce<string | null>(
      (latest, value) => (latest === null || value > latest ? value : latest),
      null
    );

  return {
    packageName,
    installationConfigured: repo.installationId !== null,
    repo: { owner: repo.owner, name: repo.name },
    externalRepo: null,
    filterConfig: repo.filterConfig,
    snapshots: selected.map(toMetricPoint),
    lastRefreshedAt,
  };
}

async function loadBotPatterns(db: Kysely<DB>): Promise<BotPattern[]> {
  const rows = await db
    .selectFrom('github_bot_patterns')
    .select(['pattern_type', 'pattern_value'])
    .execute();
  return rows.map((row) => ({
    pattern_type: row.pattern_type as BotPattern['pattern_type'],
    pattern_value: row.pattern_value,
  }));
}

/**
 * The latest snapshot's issues and pull requests as bare timestamps, for the
 * browser to derive windows the metrics table does not store.
 */
export async function getPackageHealthActivity(
  db: Kysely<DB>,
  packageName: string
): Promise<HealthActivity | null> {
  const repo = await ensureGitHubRepoForPackage(db, packageName);
  if (!repo) return null;

  const latestSnapshot = await db
    .selectFrom('github_health_snapshots')
    .select(['snapshot_date', 'raw_data'])
    .where('repo_id', '=', repo.id)
    .orderBy('snapshot_date', 'desc')
    .executeTakeFirst();
  if (!latestSnapshot) return null;

  const [rawData, patterns] = await Promise.all([
    decompressJson<RawGitHubHealthData>(latestSnapshot.raw_data),
    loadBotPatterns(db),
  ]);
  if (!rawData) return null;

  return extractHealthActivity(
    rawData,
    repo.filterConfig,
    patterns,
    latestSnapshot.snapshot_date
  );
}

export async function getPackageMetricSource(
  db: Kysely<DB>,
  packageName: string,
  metricKey: HealthMetricKey,
  windowDays: HealthWindowDays = 30
): Promise<MetricSourceData | null> {
  const repo = await ensureGitHubRepoForPackage(db, packageName);
  if (!repo) return null;

  const latestSnapshot = await db
    .selectFrom('github_health_snapshots')
    .select(['id', 'snapshot_date', 'raw_data'])
    .where('repo_id', '=', repo.id)
    .orderBy('snapshot_date', 'desc')
    .executeTakeFirst();

  if (!latestSnapshot) return null;

  if (metricKey === 'staleIssuesCount' || metricKey === 'stalePrsCount') {
    const wantedFilter = canonicalizeFilterConfig(repo.filterConfig);
    const parsedFilter = parseFilterConfig(wantedFilter);
    const metricRows = await db
      .selectFrom('github_health_metrics')
      .select(['filter_config', 'stale_issues_count', 'stale_prs_count'])
      .where('snapshot_id', '=', latestSnapshot.id)
      .where('repo_id', '=', repo.id)
      .execute();

    const exact = metricRows.find((row) => row.filter_config === wantedFilter);
    const fallback = metricRows.find((row) => row.filter_config === null);
    const selected = exact ?? fallback;

    const isIssues = metricKey === 'staleIssuesCount';
    const count = isIssues
      ? selected?.stale_issues_count ?? 0
      : selected?.stale_prs_count ?? 0;
    const kind = isIssues ? 'issue' : 'pr';

    const staleCutoff = new Date(
      new Date(latestSnapshot.snapshot_date + 'T00:00:00Z').getTime() -
        90 * 24 * 60 * 60 * 1000
    )
      .toISOString()
      .slice(0, 10);

    const labelQualifiers = (parsedFilter?.labels ?? [])
      .map((label) => `label:"${label}"`)
      .join('+');
    const searchQuery = `is:${kind}+is:open+-updated:>=${staleCutoff}${
      labelQualifiers ? `+${labelQualifiers}` : ''
    }`;
    const searchUrl = `https://github.com/${repo.owner}/${
      repo.name
    }/issues?q=${encodeURIComponent(searchQuery)}`;

    return {
      metricKey,
      snapshotDate: latestSnapshot.snapshot_date,
      repo: { owner: repo.owner, name: repo.name },
      summary: {
        count,
        staleCutoffDate: staleCutoff,
        description: `Open ${
          isIssues ? 'issues' : 'pull requests'
        } not updated since ${staleCutoff}.`,
        searchUrl,
      },
      entries: [],
    };
  }

  if (
    metricKey === 'openIssuesCount' ||
    metricKey === 'openPullRequestsCount' ||
    metricKey === 'starsCount'
  ) {
    const wantedFilter = canonicalizeFilterConfig(repo.filterConfig);
    const metricRows = await db
      .selectFrom('github_health_metrics')
      .select([
        'filter_config',
        'open_issues_count',
        'open_pull_requests_count',
        'stars_count',
      ])
      .where('snapshot_id', '=', latestSnapshot.id)
      .where('repo_id', '=', repo.id)
      .execute();

    const exact = metricRows.find((row) => row.filter_config === wantedFilter);
    const fallback = metricRows.find((row) => row.filter_config === null);
    const selected = exact ?? fallback;

    const repoUrl = `https://github.com/${repo.owner}/${repo.name}`;
    let count = 0;
    let description = '';
    let externalUrl = repoUrl;

    if (metricKey === 'openIssuesCount') {
      count = selected?.open_issues_count ?? 0;
      description = 'Total open issues on the repository.';
      externalUrl = `${repoUrl}/issues?q=${encodeURIComponent(
        'is:issue is:open'
      )}`;
    } else if (metricKey === 'openPullRequestsCount') {
      count = selected?.open_pull_requests_count ?? 0;
      description = 'Total open pull requests on the repository.';
      externalUrl = `${repoUrl}/pulls?q=${encodeURIComponent('is:pr is:open')}`;
    } else {
      count = selected?.stars_count ?? 0;
      description = 'Total stargazers on the repository.';
      externalUrl = `${repoUrl}/stargazers`;
    }

    return {
      metricKey,
      snapshotDate: latestSnapshot.snapshot_date,
      repo: { owner: repo.owner, name: repo.name },
      summary: {
        count,
        description,
        externalUrl,
      },
      entries: [],
    };
  }

  const [rawData, patterns] = await Promise.all([
    decompressJson<RawGitHubHealthData>(latestSnapshot.raw_data),
    loadBotPatterns(db),
  ]);

  const source = buildMetricSourceData(
    metricKey,
    latestSnapshot.snapshot_date,
    { owner: repo.owner, name: repo.name },
    rawData!,
    repo.filterConfig,
    patterns,
    windowDays
  );
  return WINDOWED_METRIC_KEYS.has(metricKey)
    ? { ...source, windowDays }
    : source;
}

export function getFixturePackageHealthData(
  packageName: string
): PackageHealthData {
  const snapshots = getFixtureHealthMetrics(packageName);
  const latest = snapshots[snapshots.length - 1];

  return {
    packageName,
    // Fixture-driven so the "GitHub App not installed" empty state is
    // reachable locally, not hardcoded true.
    installationConfigured: isFixtureGitHubAppInstalled(packageName),
    repo: getFixtureHealthRepo(packageName),
    externalRepo: getFixtureExternalRepo(packageName),
    filterConfig: null,
    snapshots,
    lastRefreshedAt: latest ? `${latest.snapshotDate}T00:00:00.000Z` : null,
  };
}

export function getFixtureMetricSource(
  packageName: string,
  metricKey: HealthMetricKey
): MetricSourceData | null {
  const repo = getFixtureHealthRepo(packageName);
  const snapshots = getFixtureHealthMetrics(packageName);
  const latest = snapshots[snapshots.length - 1];

  if (!repo || !latest) return null;

  const syntheticEntries = Array.from({ length: 3 }).map((_, index) => ({
    id: `${metricKey}-${index + 1}`,
    number: index + 1,
    title: `Synthetic fixture item ${index + 1} for ${metricKey}`,
    url:
      metricKey.includes('pr') ||
      metricKey === 'prsMerged30d' ||
      metricKey === 'prsOpened30d' ||
      metricKey === 'stalePrsCount'
        ? `https://github.com/${repo.owner}/${repo.name}/pull/${index + 1}`
        : `https://github.com/${repo.owner}/${repo.name}/issues/${index + 1}`,
    createdAt: `${latest.snapshotDate}T0${index + 1}:00:00.000Z`,
    closedAt:
      metricKey === 'issuesClosed30d' || metricKey === 'openCloseRatio'
        ? `${latest.snapshotDate}T1${index + 1}:00:00.000Z`
        : null,
    mergedAt:
      metricKey === 'prsMerged30d' || metricKey === 'prMergeTime'
        ? `${latest.snapshotDate}T1${index + 1}:30:00.000Z`
        : null,
    updatedAt: `${latest.snapshotDate}T1${index + 1}:45:00.000Z`,
    labels: ['fixture', metricKey],
    author: { login: 'fixture-user' },
    comments: [],
    reviews: [],
  }));

  return {
    metricKey,
    snapshotDate: latest.snapshotDate,
    repo,
    summary: {
      fixture: true,
      note: 'Fixture source data is synthetic and mirrors the raw GitHub objects shape used in production.',
    },
    entries: syntheticEntries,
  };
}

/**
 * Synthetic activity for the latest fixture snapshot: items spread evenly
 * across the raw-data window at that snapshot's 30-day rates, so windows the
 * fixtures do not store still have something plausible to derive from.
 */
export function getFixtureHealthActivity(
  packageName: string
): HealthActivity | null {
  const snapshots = getFixtureHealthMetrics(packageName);
  const latest = snapshots[snapshots.length - 1];
  if (!latest) return null;

  const HOUR_IN_MS = 60 * 60 * 1000;
  const endMs = endOfSnapshotDay(latest.snapshotDate).getTime();
  const startMs = endMs - FULL_FETCH_WINDOW_MS;
  const spread = (per30Days: number): number[] => {
    const count = Math.round(
      (per30Days * FULL_FETCH_WINDOW_MS) / (30 * DAY_IN_MS)
    );
    return Array.from(
      { length: count },
      (_, index) => startMs + ((index + 0.5) / count) * FULL_FETCH_WINDOW_MS
    );
  };
  /** `afterHours` later, varied a little per item; null once past the snapshot. */
  const later = (fromMs: number, afterHours: number | null, index: number) => {
    if (afterHours === null) return null;
    const atMs = fromMs + afterHours * (0.5 + (index % 3) * 0.5) * HOUR_IN_MS;
    return atMs <= endMs ? new Date(atMs).toISOString() : null;
  };
  /** True for `share` of indexes, evenly interleaved. */
  const pick = (index: number, share: number) =>
    Math.floor((index + 1) * share) > Math.floor(index * share);

  const closeShare = Math.min(
    1,
    latest.issuesClosed30d / Math.max(1, latest.issuesOpened30d)
  );
  const mergeShare = Math.min(
    1,
    latest.prsMerged30d / Math.max(1, latest.prsOpened30d)
  );
  const contributors = Math.max(1, latest.activeContributors30d);

  return {
    snapshotDate: latest.snapshotDate,
    coveredSince: new Date(startMs).toISOString(),
    issues: spread(latest.issuesOpened30d).map((createdMs, index) => ({
      createdAt: new Date(createdMs).toISOString(),
      closedAt: pick(index, closeShare)
        ? later(createdMs, latest.medianIssueCloseHours, index)
        : null,
      firstResponseAt: later(
        createdMs,
        latest.medianIssueFirstResponseHours,
        index
      ),
    })),
    pullRequests: spread(latest.prsOpened30d).map((createdMs, index) => {
      const mergedAt = pick(index, mergeShare)
        ? later(createdMs, latest.medianPrMergeHours, index)
        : null;
      return {
        createdAt: new Date(createdMs).toISOString(),
        mergedAt,
        // Every eighth unmerged pull request was closed instead.
        closedAt:
          mergedAt ??
          (index % 8 === 7
            ? later(createdMs, latest.medianPrMergeHours, index)
            : null),
        firstReviewAt: later(createdMs, latest.medianPrFirstReviewHours, index),
        contributor: `fixture-dev-${index % contributors}`,
      };
    }),
  };
}
