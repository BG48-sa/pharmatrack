import React, { useState } from 'react';
import { Megaphone, ExternalLink, ChevronDown, ChevronUp } from 'lucide-react';
import { Announcement, getAnnouncements, findAnnouncements } from '../services/announcements';
import { getDataFreshness, usFreshness } from '../services/liveData';

const fmtDay = (iso: string | null): string | null => {
  if (!iso) return null;
  const d = new Date(iso.slice(0, 10));
  return isNaN(d.getTime()) ? null : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
};

/**
 * The US dates kept apart (8.12.2026 review): when openFDA last published its
 * dataset, the newest original approval inside it, and the newest approval
 * announced. A gap between the last two is FDA's database trailing FDA's own
 * announcements (upstream) — not a DrugRadar ingestion failure, which would show
 * as an old dataset date instead.
 */
export const UsFreshnessLine: React.FC = () => {
  const u = usFreshness();
  if (!u || !u.refreshed) return null;
  const ingestOld = (Date.now() - Date.parse(u.refreshed)) / 864e5 > 10;
  return (
    <p className="text-[11px] text-slate-500 mt-1.5 leading-snug">
      openFDA data of {fmtDay(u.refreshed)}
      {u.newest && <> · newest approval in it {fmtDay(u.newest)}</>}
      {u.announced && <> · announced through {fmtDay(u.announced)}</>}
      {u.lagDays !== null && u.lagDays > 2 && (
        <span className="text-amber-700">
          {' '}— FDA’s database is {u.lagDays} days behind the announcements (an FDA-side delay; announced approvals are listed above)
        </span>
      )}
      {ingestOld && <span className="text-amber-700"> — DrugRadar has not received a newer openFDA dataset for over 10 days</span>}
    </p>
  );
};

const SourceChip: React.FC<{ source: Announcement['source'] }> = ({ source }) =>
  source === 'FDA' ? (
    <span className="ml-1 inline-block px-1 rounded bg-blue-50 border border-blue-200 text-[9px] font-bold text-blue-700 align-middle">FDA</span>
  ) : (
    <span className="ml-1 inline-block px-1 rounded bg-slate-100 border border-slate-200 text-[9px] font-semibold text-slate-600 align-middle" title="Manufacturer announcement re-published by Drugs.com — third-party news, not an FDA document">
      third-party news (Drugs.com)
    </span>
  );

/**
 * "Just announced" — FDA press releases newer than the openFDA data cycle.
 * Bridges the gap between an approval being announced (hours) and it becoming
 * searchable in the Approvals tab (days to ~2 weeks).
 */

const fmtDate = (iso: string): string => {
  const d = new Date(iso);
  return isNaN(d.getTime())
    ? iso
    : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
};

const Row: React.FC<{ item: Announcement }> = ({ item }) => (
  <a
    href={item.url}
    target="_blank"
    rel="noopener noreferrer"
    className="flex items-start gap-2.5 py-2 group"
  >
    <span className="shrink-0 mt-0.5 inline-flex items-center px-1.5 py-0.5 rounded-md bg-white border border-amber-200 text-[10px] font-bold text-amber-700 tabular-nums">
      {fmtDate(item.date)}
    </span>
    <span className="text-[13px] leading-snug text-slate-700 group-active:text-amber-800 min-w-0">
      {item.title}
      {item.nameLabel && (
        <span className="font-semibold" title={`FDA's headline does not name the medicine; name taken from ${item.namesFrom === 'FDA page' ? "FDA's own page on this approval" : `the matching ${item.namesFrom || 'news'} headline`}`}> — {item.nameLabel}</span>
      )}
      <SourceChip source={item.source} />
      <ExternalLink size={11} className="inline-block ml-1 mb-0.5 text-amber-500 shrink-0" />
    </span>
  </a>
);

/** Says so when the feed itself has stalled (watchdog: fda_announcements STALE). */
const FeedStatus: React.FC = () => {
  const src = getDataFreshness()?.sources?.fda_announcements;
  if (src?.status !== 'STALE') return null;
  return (
    <p className="text-[11px] font-semibold text-amber-700 mt-1 leading-snug">
      This feed is behind its daily schedule{src.sourceUpdatedAt ? ` (newest item ${fmtDay(src.sourceUpdatedAt)})` : ''} — newer announcements may be missing.
    </p>
  );
};

/** Collapsible banner for the Approvals tab (default, non-search state). */
export const AnnouncementBanner: React.FC = () => {
  const [open, setOpen] = useState(false);
  const items = getAnnouncements();
  if (items.length === 0) return null;
  const shown = open ? items : items.slice(0, 2);
  return (
    <div className="mx-4 mb-4 rounded-2xl border border-amber-200 bg-amber-50/70 px-4 py-3">
      <div className="flex items-start gap-3">
        <div className="p-2 bg-amber-100 rounded-xl text-amber-700 shrink-0">
          <Megaphone size={20} />
        </div>
        <div className="min-w-0 flex-1">
          <h3 className="font-bold text-slate-900 leading-tight">Just announced</h3>
          <p className="text-[12px] text-slate-600 mt-0.5 leading-relaxed">
            Fresh approval announcements — FDA press releases, plus manufacturer
            news re-published by Drugs.com (marked third-party). The full
            database entry (label, class, dates) can take days to ~2 weeks to
            appear in the lists and search below.
          </p>
          <FeedStatus />
        </div>
      </div>
      <div className="mt-1 divide-y divide-amber-100">
        {shown.map((a) => (
          <Row key={a.url} item={a} />
        ))}
      </div>
      {items.length > 2 && (
        <button
          onClick={() => setOpen(!open)}
          className="mt-1 inline-flex items-center gap-1 text-[12px] font-semibold text-amber-700 active:text-amber-900"
        >
          {open ? (
            <>
              Show fewer <ChevronUp size={14} />
            </>
          ) : (
            <>
              Show all {items.length} announcements <ChevronDown size={14} />
            </>
          )}
        </button>
      )}
    </div>
  );
};

/** Hint shown when an FDA search finds nothing but the query matches a fresh
 *  announcement — "approved, database entry pending" beats an empty list. */
export const AnnouncementHint: React.FC<{ query: string }> = ({ query }) => {
  const matches = findAnnouncements(query);
  if (matches.length === 0) return null;
  return (
    <div className="mx-4 mb-4 rounded-2xl border border-amber-200 bg-amber-50/70 px-4 py-3">
      <div className="flex items-start gap-3">
        <div className="p-2 bg-amber-100 rounded-xl text-amber-700 shrink-0">
          <Megaphone size={20} />
        </div>
        <div className="min-w-0 flex-1">
          <h3 className="font-bold text-slate-900 leading-tight">
            Announced — database entry pending
          </h3>
          <p className="text-[12px] text-slate-600 mt-0.5 leading-relaxed">
            “{query}” matches a recent approval announcement. Newly approved drugs
            take days to ~2 weeks to become searchable in openFDA — until then,
            read the announcement itself:
          </p>
          <div className="mt-1 divide-y divide-amber-100">
            {matches.map((a) => (
              <Row key={a.url} item={a} />
            ))}
          </div>
        </div>
      </div>
    </div>
  );
};
