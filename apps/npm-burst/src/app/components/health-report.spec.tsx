import { fireEvent, render, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import type { HealthActivity } from '@npm-burst/github-data-access';
import type { PackageHealthResponse } from '../../server/functions/health.telefunc';
import type { HealthWindow } from '../utils/time-window';
import { HealthReport } from './health-report';

const maintainerStatus = vi.fn((_pkg: string) =>
  Promise.resolve({ isMaintainer: false })
);

vi.mock('../context/auth-context', () => ({
  useSafeAuth: () => ({ isSignedIn: false, isLoaded: true, isAdmin: false }),
  useSafeClerkActions: () => ({
    openSignIn: vi.fn(),
    linkGitHubAccount: vi.fn(() => Promise.resolve()),
  }),
}));

vi.mock('../../server/functions/health.telefunc', () => ({
  onRefreshHealthMetricsWithGitHubUserAccess: vi.fn(() => Promise.resolve({})),
  onGetPackageMaintainerStatus: (pkg: string) => maintainerStatus(pkg),
}));

const metricSource = vi.fn((..._args: unknown[]) => Promise.resolve(null));
const healthActivity = vi.fn(
  (_pkg: string): Promise<HealthActivity | null> => Promise.resolve(null)
);

vi.mock('../../server/functions/health-source.telefunc', () => ({
  onGetHealthMetricSource: (...args: unknown[]) => metricSource(...args),
  onGetHealthActivity: (pkg: string) => healthActivity(pkg),
}));

vi.mock('../hooks/use-warning-toast', () => ({
  useWarningToast: () => undefined,
}));

vi.mock('../store', () => ({
  useAppStore: (selector: (s: unknown) => unknown) =>
    selector({ isRevalidatingHealth: false }),
  appStore: {
    getState: () => ({
      setHealth: vi.fn(),
      cacheCurrentPackageData: vi.fn(),
    }),
  },
}));

function buildHealth(
  overrides: Partial<PackageHealthResponse> = {}
): PackageHealthResponse {
  return {
    packageName: 'nx',
    installationConfigured: true,
    githubUserAuthAvailable: false,
    repo: { owner: 'nrwl', name: 'nx' },
    externalRepo: null,
    filterConfig: null,
    lastRefreshedAt: new Date().toISOString(),
    warnings: [],
    snapshots: [
      {
        snapshotDate: '2026-08-16',
        issuesOpened30d: 10,
        issuesClosed30d: 8,
        prsOpened30d: 5,
        prsMerged30d: 4,
        prsClosedUnmerged30d: 1,
        medianIssueFirstResponseHours: null,
        medianIssueCloseHours: 30,
        medianPrFirstReviewHours: null,
        medianPrMergeHours: null,
        activeContributors30d: 3,
        staleIssuesCount: 2,
        stalePrsCount: 1,
        openIssuesCount: 40,
        openPullRequestsCount: 12,
        starsCount: 100,
        avgIssueCloseHours: 48,
        p95IssueCloseHours: 240,
        avgPrMergeHours: 12,
        p95PrMergeHours: 72,
        avgIssueAgeHours: 2400,
        p95IssueAgeHours: 12000,
        avgPrAgeHours: 300,
        p95PrAgeHours: 1200,
      },
    ],
    ...overrides,
  };
}

describe('HealthReport', () => {
  beforeEach(() => vi.clearAllMocks());

  it('renders the metric rows and the repository once there are snapshots', () => {
    const { getByText } = render(<HealthReport health={buildHealth()} />);
    expect(getByText('Issues Opened')).toBeTruthy();
    expect(getByText('nrwl/nx')).toBeTruthy();
  });

  it('does not render the refresh control — that lives in the tab strip', () => {
    const { queryByRole } = render(<HealthReport health={buildHealth()} />);
    expect(queryByRole('button', { name: /Refresh with GitHub/ })).toBeNull();
  });

  describe('without a GitHub repository', () => {
    it('names the host when the package is hosted elsewhere', () => {
      // "Lists no repository" and "lists one we can't read" need different
      // explanations; the second must not claim there is no repository.
      const { getByText } = render(
        <HealthReport
          health={buildHealth({
            repo: null,
            snapshots: [],
            externalRepo: {
              host: 'gitlab.com',
              url: 'https://gitlab.com/a/b',
            },
          })}
        />
      );
      expect(getByText('Hosted on gitlab.com')).toBeTruthy();
      expect(getByText(/View the repository on gitlab\.com/)).toBeTruthy();
    });

    it('falls back to the no-repository state when npm lists none', () => {
      const { getByText } = render(
        <HealthReport
          health={buildHealth({
            repo: null,
            snapshots: [],
            externalRepo: null,
          })}
        />
      );
      expect(getByText('No linked repository')).toBeTruthy();
    });
  });

  describe('sections and variants', () => {
    it('groups the rows under Issues, Pull Requests and Other', () => {
      const { getByRole } = render(<HealthReport health={buildHealth()} />);
      expect(getByRole('heading', { name: 'Issues' })).toBeTruthy();
      expect(getByRole('heading', { name: 'Pull Requests' })).toBeTruthy();
      expect(getByRole('heading', { name: 'Other' })).toBeTruthy();
    });

    it('formats durations and switches the headline with the toggle', () => {
      const { getByText } = render(<HealthReport health={buildHealth()} />);
      const row = getByText('Issue Backlog Age').closest(
        '[role="button"]'
      ) as HTMLElement;
      // 2400h = 100 days.
      expect(within(row).getByText('100d')).toBeTruthy();

      fireEvent.click(within(row).getByRole('button', { name: 'P95' }));
      // 12000h = 500 days.
      expect(within(row).getByText('500d')).toBeTruthy();
      expect(
        within(row)
          .getByRole('button', { name: 'P95' })
          .getAttribute('aria-pressed')
      ).toBe('true');
    });

    it('renders n/a when the latest value is null', () => {
      const { getByText } = render(
        <HealthReport
          health={buildHealth({
            snapshots: [{ ...buildHealth().snapshots[0], avgPrAgeHours: null }],
          })}
        />
      );
      const row = getByText('PR Backlog Age').closest(
        '[role="button"]'
      ) as HTMLElement;
      expect(within(row).getByText('n/a')).toBeTruthy();
    });

    it('shows a single-variant row without a toggle', () => {
      const { getByText } = render(<HealthReport health={buildHealth()} />);
      const row = getByText('Issue First Response').closest(
        '[role="button"]'
      ) as HTMLElement;
      expect(within(row).queryByRole('button')).toBeNull();
    });
  });

  describe('charts', () => {
    const base = buildHealth().snapshots[0];

    /** Twenty daily snapshots; open issues shrink so the Δ series goes negative. */
    const dailySnapshots = Array.from({ length: 20 }, (_, index) => ({
      ...base,
      snapshotDate: `2026-03-${String(index + 1).padStart(2, '0')}`,
      openIssuesCount: 40 - index,
      avgIssueCloseHours: 48 + index,
    }));

    function expandRow(
      label: string,
      health = buildHealth({ snapshots: dailySnapshots })
    ) {
      const utils = render(<HealthReport health={health} />);
      const rowButton = utils
        .getByText(label)
        .closest('[role="button"]') as HTMLElement;
      fireEvent.click(rowButton);
      const row = rowButton.parentElement as HTMLElement;
      const chart = within(row).getByRole('img', { name: label });
      return { ...utils, row, rowButton, chart };
    }

    /** Variant ids of the plotted series, in paint order. */
    function seriesIds(chart: Element): (string | null)[] {
      return Array.from(chart.querySelectorAll('g.ts-chart__dot')).map(
        (group) => group.getAttribute('data-ts-key')
      );
    }

    function areaIds(chart: Element): (string | null)[] {
      return Array.from(chart.querySelectorAll('g.ts-chart__area')).map(
        (group) => group.getAttribute('data-ts-key')
      );
    }

    it('draws every stat of a duration row with the selected one on top', () => {
      const { row, rowButton, chart } = expandRow('Issue Resolution Time');
      expect(seriesIds(chart)).toEqual(['p95', 'median', 'avg']);
      expect(areaIds(chart)).toEqual(['avg-area']);
      expect(
        chart.querySelector('[stroke="var(--chart-series-p95)"]')
      ).toBeTruthy();

      const legend = within(row).getByRole('group', { name: 'Series' });
      fireEvent.click(within(legend).getByRole('button', { name: /P95/ }));
      expect(
        within(rowButton)
          .getByRole('button', { name: 'P95' })
          .getAttribute('aria-pressed')
      ).toBe('true');
      expect(seriesIds(chart).at(-1)).toBe('p95');
      expect(areaIds(chart)).toEqual(['p95-area']);
    });

    it('draws only the selected series when the other variant is a delta', () => {
      const { row, chart } = expandRow('Open Issues');
      expect(seriesIds(chart)).toEqual(['total']);
      expect(within(row).queryByRole('group', { name: 'Series' })).toBeNull();
    });

    it('thins x-axis labels and keeps the ends inside the plot', () => {
      const { chart } = expandRow('PRs Merged');
      const labels = Array.from(
        chart.querySelectorAll('text[data-ts-key^="x-tick-label"]')
      );
      expect(labels.length).toBeGreaterThan(1);
      expect(labels.length).toBeLessThan(20);
      expect(labels[0].textContent).toMatch(/Mar 1, 2026/);
      expect(labels[0].getAttribute('text-anchor')).toBe('start');
      const last = labels[labels.length - 1];
      expect(last.textContent).toMatch(/Mar 20, 2026/);
      expect(last.getAttribute('text-anchor')).toBe('end');
    });

    it('shows every series for the focused snapshot in the tooltip', () => {
      const { chart } = expandRow('Issue Resolution Time');
      fireEvent.focus(chart);
      fireEvent.keyDown(chart, { key: 'End' });

      const host = chart.closest('.ts-chart-host') as HTMLElement;
      const tip = within(host).getByRole('status');
      const summary = tip.getAttribute('aria-label') ?? '';
      expect(summary).toMatch(/Mar 20, 2026/);
      // avgIssueCloseHours = 48 + 19 = 67h.
      expect(summary).toMatch(/Avg: 2\.8d/);
      expect(summary).toMatch(/Median: 30h/);
      expect(summary).toMatch(/P95: 10d/);

      // Markers at the focused snapshot grow; the rest keep their size.
      const focused = chart.querySelectorAll(
        'circle[data-ts-key$=":2026-03-20"]'
      );
      expect(focused).toHaveLength(3);
      focused.forEach((marker) => expect(marker.getAttribute('r')).toBe('5'));
      expect(
        chart
          .querySelector('circle[data-ts-key$=":2026-03-01"]')
          ?.getAttribute('r')
      ).not.toBe('5');
    });

    it('draws a sparkline per row and a zero line once values go negative', () => {
      const { getByText } = render(
        <HealthReport health={buildHealth({ snapshots: dailySnapshots })} />
      );
      const row = getByText('Open Issues').closest(
        '[role="button"]'
      ) as HTMLElement;
      const sparkline = () =>
        within(row).getByRole('img', { name: /trend$/ }) as Element;

      expect(
        sparkline().querySelector('path[stroke="currentColor"]')
      ).toBeTruthy();
      expect(sparkline().querySelector('.ts-chart__rule')).toBeNull();

      fireEvent.click(within(row).getByRole('button', { name: 'Δ' }));
      expect(sparkline().querySelector('.ts-chart__rule')).toBeTruthy();
    });
  });
  describe('activity window', () => {
    const base = buildHealth().snapshots[0];
    const snapshots = ['2026-05-01', '2026-08-09', '2026-08-16'].map(
      (snapshotDate) => ({ ...base, snapshotDate })
    );

    /** Three issues opened in the last week before Aug 16, one of them closed. */
    const activity: HealthActivity = {
      snapshotDate: '2026-08-16',
      coveredSince: '2026-05-17T00:00:00.000Z',
      issues: [
        {
          createdAt: '2026-08-01T00:00:00.000Z',
          closedAt: null,
          firstResponseAt: null,
        },
        {
          createdAt: '2026-08-11T00:00:00.000Z',
          closedAt: '2026-08-12T12:00:00.000Z',
          firstResponseAt: '2026-08-11T02:00:00.000Z',
        },
        {
          createdAt: '2026-08-14T00:00:00.000Z',
          closedAt: null,
          firstResponseAt: null,
        },
        {
          createdAt: '2026-08-15T00:00:00.000Z',
          closedAt: null,
          firstResponseAt: null,
        },
      ],
      pullRequests: [],
    };

    let renders = 0;

    /** Holds the window the way the dashboard's store does. */
    function Harness({ initial = '30d' }: { initial?: HealthWindow }) {
      const [healthWindow, setHealthWindow] = useState<HealthWindow>(initial);
      // A distinct refresh stamp per test keeps the activity cache out of it.
      const [health] = useState(() =>
        buildHealth({
          snapshots,
          lastRefreshedAt: `2026-08-16T00:00:${String(renders++).padStart(
            2,
            '0'
          )}.000Z`,
        })
      );
      return (
        <HealthReport
          health={health}
          healthWindow={healthWindow}
          onHealthWindowChange={setHealthWindow}
        />
      );
    }

    function rowOf(utils: ReturnType<typeof render>, label: string) {
      return utils.getByText(label).closest('[role="button"]') as HTMLElement;
    }

    it('shows the stored 30-day metrics without asking for activity', () => {
      const utils = render(<Harness />);
      const toggle = utils.getByRole('group', { name: 'Activity window' });
      expect(
        within(toggle)
          .getByRole('button', { name: '30 days' })
          .getAttribute('aria-pressed')
      ).toBe('true');
      expect(
        within(rowOf(utils, 'Issues Opened')).getByText('10')
      ).toBeTruthy();
      expect(
        utils.getByText('Created in the trailing 30-day window')
      ).toBeTruthy();
      expect(healthActivity).not.toHaveBeenCalled();
    });

    it('derives 7-day metrics from the activity once it is selected', async () => {
      healthActivity.mockResolvedValueOnce(activity);
      const utils = render(<Harness />);
      fireEvent.click(utils.getByRole('button', { name: '7 days' }));

      // Windowed rows wait for the activity; point-in-time rows do not.
      expect(within(rowOf(utils, 'Issues Opened')).getByText('…')).toBeTruthy();
      expect(
        within(rowOf(utils, 'Issue Backlog Age')).getByText('100d')
      ).toBeTruthy();

      await waitFor(() =>
        expect(
          within(rowOf(utils, 'Issues Opened')).getByText('3')
        ).toBeTruthy()
      );
      expect(healthActivity).toHaveBeenCalledTimes(1);
      expect(healthActivity).toHaveBeenCalledWith('nx');
      expect(
        utils.getByText('Created in the trailing 7-day window')
      ).toBeTruthy();
      expect(within(rowOf(utils, 'Issues Closed')).getByText('1')).toBeTruthy();
      expect(
        within(rowOf(utils, 'Close/Open Ratio')).getByText('0.33x')
      ).toBeTruthy();
      // Opened Aug 11, closed 36 hours later.
      expect(
        within(rowOf(utils, 'Issue Resolution Time')).getByText('36h')
      ).toBeTruthy();
      expect(
        within(rowOf(utils, 'Issue First Response')).getByText('2.0h')
      ).toBeTruthy();
      expect(
        utils.getByLabelText('Issues opened in the trailing 7 days').textContent
      ).toBe('3');
      // The May snapshot is older than the activity reaches.
      expect(utils.getByText(/reaches back to Aug 9, 2026/)).toBeTruthy();
    });

    it('charts only the snapshots the activity can reach', async () => {
      healthActivity.mockResolvedValueOnce(activity);
      const utils = render(<Harness initial="7d" />);
      await waitFor(() =>
        expect(
          within(rowOf(utils, 'Issues Opened')).getByText('3')
        ).toBeTruthy()
      );
      const rowButton = rowOf(utils, 'Issues Opened');
      fireEvent.click(rowButton);
      const chart = within(rowButton.parentElement as HTMLElement).getByRole(
        'img',
        { name: 'Issues Opened' }
      );
      expect(chart.querySelectorAll('circle[data-ts-key]')).toHaveLength(2);
    });

    it('goes back to the stored metrics without refetching', async () => {
      healthActivity.mockResolvedValueOnce(activity);
      const utils = render(<Harness initial="7d" />);
      await waitFor(() =>
        expect(
          within(rowOf(utils, 'Issues Opened')).getByText('3')
        ).toBeTruthy()
      );
      fireEvent.click(utils.getByRole('button', { name: '30 days' }));
      expect(
        within(rowOf(utils, 'Issues Opened')).getByText('10')
      ).toBeTruthy();
      fireEvent.click(utils.getByRole('button', { name: '7 days' }));
      expect(within(rowOf(utils, 'Issues Opened')).getByText('3')).toBeTruthy();
      expect(healthActivity).toHaveBeenCalledTimes(1);
    });

    it('says so when the activity cannot be loaded', async () => {
      healthActivity.mockRejectedValueOnce(new Error('offline'));
      const utils = render(<Harness initial="7d" />);
      await waitFor(() =>
        expect(utils.getByText(/Couldn't load the source data/)).toBeTruthy()
      );
      expect(
        within(rowOf(utils, 'Issues Opened')).getByText('n/a')
      ).toBeTruthy();
    });

    it('asks for source data covering the selected window', async () => {
      healthActivity.mockResolvedValueOnce(activity);
      const utils = render(<Harness initial="7d" />);
      await waitFor(() =>
        expect(
          within(rowOf(utils, 'Issues Opened')).getByText('3')
        ).toBeTruthy()
      );

      const windowedRow = rowOf(utils, 'Issues Opened');
      fireEvent.click(windowedRow);
      fireEvent.click(
        within(windowedRow.parentElement as HTMLElement).getByRole('button', {
          name: 'View source data',
        })
      );
      expect(metricSource).toHaveBeenLastCalledWith('nx', 'issuesOpened30d', 7);
      await waitFor(() =>
        expect(
          utils.getByText(/^Latest snapshot: .* · trailing 7 days$/)
        ).toBeTruthy()
      );
      fireEvent.keyDown(document, { key: 'Escape' });

      // Backlog age is point-in-time, whatever the window.
      const backlogRow = rowOf(utils, 'Issue Backlog Age');
      fireEvent.click(backlogRow);
      fireEvent.click(
        within(backlogRow.parentElement as HTMLElement).getByRole('button', {
          name: 'View source data',
        })
      );
      expect(metricSource).toHaveBeenLastCalledWith(
        'nx',
        'issueBacklogAge',
        30
      );
    });
  });
});
