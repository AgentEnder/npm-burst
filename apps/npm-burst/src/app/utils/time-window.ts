export type TimeWindow = '30d' | '90d' | '6mo' | '1y' | 'all';
export type MigrationTimeWindow = '90d' | '180d' | '1y' | 'all';
export type MigrationGranularity = 'major' | 'minor' | 'patch';
/** Trailing window the Health tab's activity metrics cover. */
export type HealthWindow = '30d' | '7d';

export const MIGRATION_GRANULARITY_OPTIONS = [
  { value: 'major' as const, label: 'Major' },
  { value: 'minor' as const, label: 'Minor' },
  { value: 'patch' as const, label: 'Patch' },
] as const;

export const TIME_WINDOW_OPTIONS = [
  { value: '30d' as const, label: '30d' },
  { value: '90d' as const, label: '90d' },
  { value: '6mo' as const, label: '6mo' },
  { value: '1y' as const, label: '1y' },
  { value: 'all' as const, label: 'All' },
] as const;

export const MIGRATION_WINDOW_OPTIONS = [
  { value: '90d' as const, label: '90d' },
  { value: '180d' as const, label: '180d' },
  { value: '1y' as const, label: '1y' },
  { value: 'all' as const, label: 'All' },
] as const;

export const HEALTH_WINDOW_OPTIONS = [
  { value: '30d' as const, label: '30 days', days: 30 as const },
  { value: '7d' as const, label: '7 days', days: 7 as const },
] as const;

/**
 * Returns the cutoff date for a given time window relative to today.
 * Returns null for 'all' (no filtering).
 */
export function getTimeWindowCutoff(window: TimeWindow): Date | null {
  if (window === 'all') return null;
  const now = new Date();
  now.setHours(0, 0, 0, 0);

  switch (window) {
    case '30d':
      now.setDate(now.getDate() - 30);
      return now;
    case '90d':
      now.setDate(now.getDate() - 90);
      return now;
    case '6mo':
      now.setMonth(now.getMonth() - 6);
      return now;
    case '1y':
      now.setFullYear(now.getFullYear() - 1);
      return now;
  }
}

/**
 * Returns the max days for a migration time window.
 * Returns null for 'all' (no filtering).
 */
export function getMigrationMaxDays(
  window: MigrationTimeWindow
): number | null {
  switch (window) {
    case '90d':
      return 90;
    case '180d':
      return 180;
    case '1y':
      return 365;
    case 'all':
      return null;
  }
}
