import { NovelApproval } from '../types';

/**
 * CDER Novel Drug Approvals service.
 *
 * The main Approvals view is driven live by openFDA, which requires the
 * `openfda.pharm_class_epc` field — a harmonised field that lags real approvals,
 * so the newest novel drugs are dropped from that view for weeks/months. This
 * service serves CDER's official "Novel Drug Therapy Approvals" lists from a
 * bundled snapshot (novel-approvals.json) so those drugs always appear.
 *
 * Regenerate the snapshot with scripts/build-novel-approvals.py.
 */

const NOVEL_SOURCE_BASE =
  'https://www.fda.gov/drugs/novel-drug-approvals-fda/novel-drug-approvals-';

// Starts empty; services/liveData.ts loads the shipped snapshot at startup.
let data: Record<string, NovelApproval[]> = {};

// Swap in a fresher snapshot fetched at runtime (see services/liveData.ts).
export const __setNovelData = (d: Record<string, NovelApproval[]>): void => { data = d; };

/** Years available, newest first (e.g. ['2026', '2025']). */
// JS orders integer-like keys ascending, so sort explicitly.
export const getNovelYears = (): string[] => Object.keys(data).sort().reverse();

type Dated = { date?: string | null };

/**
 * Year tabs, newest first: every year with a roster, plus the year of any approval
 * the watchdog reports as missing. In January the first approvals of the new year
 * arrive weeks before its roster is exported: they get their own tab instead of
 * standing under last year's heading. A year whose list is still empty and has
 * nothing missing gets no tab.
 */
export const novelTabYears = (missing: Dated[] = []): string[] => {
  const newest = getNovelYears()[0] || '';
  const extra = missing.map((m) => (m.date || '').slice(0, 4)).filter((y) => /^\d{4}$/.test(y) && y > newest);
  return [...new Set([...getNovelYears(), ...extra])]
    .filter((y) => data[y]?.length || missing.some((m) => (m.date || '').startsWith(y)))
    .sort()
    .reverse();
};

/** The missing approvals that belong under a year's tab (no usable tab of their own: the newest one). */
export const missingForYear = <T extends Dated>(missing: T[], year: string, tabs: string[]): T[] =>
  missing.filter((m) => {
    const y = (m.date || '').slice(0, 4);
    return (tabs.includes(y) ? y : tabs[0]) === year;
  });

/** Official CDER novel approvals for a year, newest approval first. */
export const getNovelApprovals = (year: string): NovelApproval[] => data[year] || [];

/** Every year's roster in one list — read by the Europe tab's EU → US lookup (services/usApproval.ts). */
export const allNovelApprovals = (): NovelApproval[] => Object.values(data).flat();

/** Link to the FDA page this year's list was sourced from. */
export const novelSourceUrl = (year: string): string => `${NOVEL_SOURCE_BASE}${year}`;

/** Client-side free-text filter over brand, ingredient, and indication. */
export const filterNovel = (entries: NovelApproval[], query: string): NovelApproval[] => {
  const q = query.trim().toLowerCase();
  if (!q) return entries;
  return entries.filter(
    (e) =>
      e.brandName.toLowerCase().includes(q) ||
      e.genericName.toLowerCase().includes(q) ||
      e.indication.toLowerCase().includes(q)
  );
};
