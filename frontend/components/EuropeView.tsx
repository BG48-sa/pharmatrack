import React, { useEffect, useMemo, useState } from 'react';
import { storeGet, storeSet } from '../services/storage';
import {
  recentApprovals,
  pipeline,
  withdrawn,
  withdrawnCount,
  goneToDetail,
  emaGeneratedDate,
  estimatedDecisionDate,
  approvalToDetail,
  pipelineToDetail,
  splitAreas,
  distinctMedicines,
  emaCatalogueLoaded,
  EmaFilter,
} from '../services/emaService';
import { getDataFreshness, EuLabelCheck } from '../services/liveData';
import Loader from './Loader';
import { EmaMedicine, EmaPipelineItem, EmaGoneItem, DrugDetailData } from '../types';
import EmaBadges from './EmaBadges';
import { describeRegisterEnd } from '../services/euRegister';
import { findDiseaseMatches, DiseaseEntity, classForInn } from '../services/diseaseEntities';
import DiseaseClassCard from './DiseaseClassCard';
import {
  CalendarClock, CheckCircle2, Hourglass, Building2, Sparkles, Info, Star, FlaskConical, BellRing, Pill, ExternalLink, GitCompare, Ban,
} from 'lucide-react';

interface Props {
  query: string;
  onSelect: (d: DrugDetailData) => void;
  /** ISO timestamp of the user's previous visit, for "NEW since you last looked". */
  lastVisitISO: string | null;
  /** Jump to the Trials tab pre-searched for the given disease/drug. */
  onSearchTrials: (query: string) => void;
  /** Indications the user already follows for decision alerts. */
  watchedTerms?: string[];
  /** Follow the current indication query for on-device decision reminders. */
  onWatchIndication?: (term: string) => void;
  /** Open the side-by-side comparison for a curated disease drug class. */
  onCompareDisease?: (e: DiseaseEntity) => void;
  /** Whether the data snapshots have arrived (App.tsx). Until the EU catalogue
   *  is applied the tab says "loading" / "unavailable", never "no medicines". */
  dataState?: 'loading' | 'ready' | 'unavailable';
  onRetryData?: () => void;
  /** Result of the last weekly EU label check (from the label index, once loaded). */
  labelCheck?: EuLabelCheck | null;
}

const fmtShort = (iso?: string | null): string | null => {
  if (!iso) return null;
  const d = new Date(iso.slice(0, 10));
  return isNaN(d.getTime()) ? null : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
};

/** One line per source under the sub-tabs: how current the catalogue and the
 *  label texts are, and — when the last weekly label check could not re-check
 *  everything against EMA — how many labels were not re-verified (they are
 *  shown from their last verified extract, not treated as wrong). */
const EuSourceStatus: React.FC<{ check?: EuLabelCheck | null }> = ({ check }) => {
  const f = getDataFreshness();
  const cat = fmtShort(f?.currentThrough.euCatalogue);
  const labels = fmtShort(f?.currentThrough.euLabels || check?.generated);
  const notRechecked = (check?.unchecked.length || 0);
  const failed = check?.downloadFailed.length || 0;
  const listOnly = check?.listOnly.length || 0;
  const ema = f?.sources?.ema_medicines_report;
  const labelsStale = f?.sources?.ema_epar_documents?.status === 'STALE' || notRechecked > 0 || failed > 0;
  if (!cat && !labels) return null;
  return (
    <div className="text-[11px] text-slate-500 leading-snug mb-3 space-y-0.5">
      {cat && <p>EU catalogue: EMA report of {cat}</p>}
      {!!ema?.missingItems?.length && (
        <p className="text-amber-700">
          In EMA’s report but not listed here yet: {ema.missingItems.map((m) => `${m.name}${m.reason ? ` (${m.reason.split(':')[0]})` : ''}`).join(', ')}
        </p>
      )}
      {ema?.unverified && <p className="text-amber-700">Completeness against EMA’s report was not verified in this release.</p>}
      {labels && (
        <p>
          Label texts: compared with EMA’s document list on {labels}
          {labelsStale && (notRechecked || failed) ? (
            <span className="text-amber-700">
              {' '}({[notRechecked ? `${notRechecked} could not be checked — EMA limits requests` : '', failed ? `${failed} newer version${failed === 1 ? '' : 's'} not downloaded yet` : ''].filter(Boolean).join(', ')}; the last stored text is shown)
            </span>
          ) : null}
          {listOnly > 0 && <span> · {listOnly} unchanged according to that list; EMA refused the extra check of the PDF itself</span>}
        </p>
      )}
    </div>
  );
};

type SubView = 'approved' | 'expected' | 'withdrawn';

const FILTERS: Array<{ key: EmaFilter; label: string }> = [
  { key: 'all', label: 'All' },
  { key: 'atmp', label: 'Advanced therapy' },
  { key: 'orphan', label: 'Orphan' },
  { key: 'prime', label: 'PRIME' },
  { key: 'gen', label: 'Generic' },
];

// Official generic-medicine registers (cited when the Generic filter is active).
const GENERIC_REGISTERS = [
  { label: 'EU Community Register', uri: 'https://ec.europa.eu/health/documents/community-register/html/index_en.htm' },
  { label: 'FDA First Generic Approvals', uri: 'https://www.fda.gov/drugs/drug-and-biologic-approval-and-ind-activity-reports/first-generic-drug-approvals' },
];

const fmt = (iso?: string): string => {
  if (!iso) return '—';
  const d = new Date(iso.length === 7 ? `${iso}-01` : iso);
  if (isNaN(d.getTime())) return iso;
  return d.toLocaleDateString('en-GB', { year: 'numeric', month: 'short', day: 'numeric' });
};

const daysFromToday = (iso: string): number => {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return NaN;
  const today = new Date(new Date().toISOString().slice(0, 10));
  return Math.round((d.getTime() - today.getTime()) / 86_400_000);
};

const AreaTags: React.FC<{ area: string }> = ({ area }) => {
  const tags = splitAreas(area).slice(0, 3);
  if (tags.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-1 mt-2">
      {tags.map((t) => (
        <span key={t} className="inline-flex items-center px-2 py-0.5 rounded-md bg-blue-50 text-blue-700 text-[11px] font-medium">
          {t}
        </span>
      ))}
    </div>
  );
};

const ApprovedCard: React.FC<{ m: EmaMedicine; isNew: boolean; onClick: () => void }> = ({ m, isNew, onClick }) => (
  <button onClick={onClick} className="w-full text-left bg-white rounded-2xl shadow-sm border border-slate-200 p-4 active:bg-slate-50 transition-colors">
    <div className="flex justify-between items-start gap-3">
      <div className="min-w-0">
        <div className="flex items-center flex-wrap gap-2">
          <h3 className="font-bold text-slate-900 text-base leading-tight">{m.n}</h3>
          {isNew && (
            <span className="inline-flex items-center px-1.5 py-0.5 rounded bg-green-100 text-green-800 border border-green-200 text-[10px] font-bold uppercase tracking-wider">
              New
            </span>
          )}
        </div>
        <p className="text-sm text-slate-500 font-medium mt-0.5 truncate">{m.inn || m.sub}</p>
      </div>
      <div className="text-right shrink-0">
        <div className="text-sm font-bold text-blue-700 leading-none">{fmt(m.d)}</div>
        <div className="text-[10px] text-slate-400 font-semibold uppercase tracking-wider mt-1">EU MA</div>
        {m.ec === 'register' && (
          <div className="text-[10px] text-blue-600 font-semibold mt-0.5" title="Commission decision date from the EU Union Register; EMA's product record still shows the CHMP opinion">
            EC decision · Union Register
          </div>
        )}
      </div>
    </div>
    <AreaTags area={m.area} />
    <EmaBadges flags={m} className="mt-2" />
    {m.rw && (
      <p className="mt-2 inline-flex items-center px-2 py-1 rounded-md bg-amber-50 border border-amber-200 text-amber-900 text-[11px] font-semibold leading-snug">
        {describeRegisterEnd(m.rw, fmt).short}
      </p>
    )}
  </button>
);

const ExpectedCard: React.FC<{ m: EmaPipelineItem; onClick: () => void }> = ({ m, onClick }) => {
  const decision = estimatedDecisionDate(m.op);
  const days = daysFromToday(decision);
  return (
    <button onClick={onClick} className="w-full text-left bg-white rounded-2xl shadow-sm border border-slate-200 p-4 active:bg-slate-50 transition-colors">
      <div className="flex justify-between items-start gap-3">
        <div className="min-w-0">
          <div className="flex items-center flex-wrap gap-2">
            <h3 className="font-bold text-slate-900 text-base leading-tight">{m.n}</h3>
            <span className="inline-flex items-center px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-700 border border-indigo-200 text-[10px] font-bold uppercase tracking-wider">
              {m.outcome === 'unknown' ? 'Opinion' : m.reexam ? 'Positive · re-exam' : 'Positive · EC pending'}
            </span>
          </div>
          <p className="text-sm text-slate-500 font-medium mt-0.5 truncate">{m.inn || m.sub}</p>
        </div>
        <div className="text-right shrink-0">
          <div className="text-[10px] text-slate-400 font-semibold uppercase tracking-wider">{m.outcome === 'unknown' ? 'Opinion outcome' : 'Est. EC decision'}</div>
          <div className="text-sm font-bold text-indigo-700 leading-none mt-0.5">{m.outcome === 'unknown' ? 'not recorded' : fmt(decision)}</div>
          {Number.isFinite(days) && (
            <div className="text-[11px] text-slate-400 font-semibold mt-1">
              {days >= 0
                ? `~${days} day${days === 1 ? '' : 's'}`
                : `${-days} day${days === -1 ? '' : 's'} past the estimate — still pending in EMA data of ${fmt(emaGeneratedDate())}`}
            </div>
          )}
        </div>
      </div>
      <AreaTags area={m.area} />
      <div className="flex items-center justify-between mt-2">
        <EmaBadges flags={m} stage={m.outcome === 'unknown' ? 'opinion' : 'recommended'} />
        <span className="text-[11px] text-slate-400 shrink-0 ml-2">opinion {fmt(m.op)}</span>
      </div>
    </button>
  );
};

// Colour the status pill by what happened: the applicant walked away (grey),
// the regulator said no (red), or a former MA ended (amber).
const statusTone = (st: string): string => {
  if (/refused|negative/i.test(st)) return 'bg-red-50 text-red-700 border-red-200';
  if (/application|rolling review/i.test(st)) return 'bg-slate-100 text-slate-600 border-slate-200';
  return 'bg-amber-50 text-amber-800 border-amber-200';
};

const WithdrawnCard: React.FC<{ m: EmaGoneItem; onClick: () => void }> = ({ m, onClick }) => (
  <button onClick={onClick} className="w-full text-left bg-white rounded-2xl shadow-sm border border-slate-200 p-4 active:bg-slate-50 transition-colors">
    <div className="flex justify-between items-start gap-3">
      <div className="min-w-0">
        <div className="flex items-center flex-wrap gap-2">
          <h3 className="font-bold text-slate-900 text-base leading-tight">{m.n}</h3>
          <span className={`inline-flex items-center px-1.5 py-0.5 rounded border text-[10px] font-bold uppercase tracking-wider ${statusTone(m.st)}`}>
            {m.st}
          </span>
        </div>
        <p className="text-sm text-slate-500 font-medium mt-0.5 truncate">{m.inn || m.sub}</p>
      </div>
      <div className="text-right shrink-0">
        <div className="text-[10px] text-slate-400 font-semibold uppercase tracking-wider">{/negative/i.test(m.st) ? 'CHMP opinion' : /refused/i.test(m.st) ? 'Refused' : /application|rolling/i.test(m.st) ? 'Withdrawn by applicant' : m.ex ? 'Last EC decision' : 'MA ended'}</div>
        <div className="text-sm font-bold text-slate-700 leading-none mt-0.5">{m.e ? fmt(m.e) : 'date not recorded'}</div>
        {m.d && <div className="text-[11px] text-slate-400 font-semibold mt-1">authorised {fmt(m.d)}</div>}
      </div>
    </div>
    <AreaTags area={m.area} />
    <div className="flex items-center justify-between mt-2">
      <EmaBadges flags={m} stage={m.d ? 'granted' : 'never'} />
      {m.holder && <span className="text-[11px] text-slate-400 shrink-0 ml-2 truncate max-w-[45%]">{m.holder}</span>}
    </div>
  </button>
);

const ShowMore: React.FC<{ shown: number; total: number; onMore: () => void }> = ({ shown, total, onMore }) =>
  shown < total ? (
    <button
      onClick={onMore}
      className="w-full py-2.5 rounded-xl text-sm font-semibold bg-slate-100 text-slate-700 border border-slate-200 active:bg-slate-200"
    >
      Showing {shown} of {total} — show {Math.min(60, total - shown)} more
    </button>
  ) : null;

const EuropeView: React.FC<Props> = ({ query, onSelect, lastVisitISO, onSearchTrials, watchedTerms, onWatchIndication, onCompareDisease, dataState = 'ready', onRetryData, labelCheck }) => {
  const [sub, setSub] = useState<SubView>('approved');
  const [filter, setFilter] = useState<EmaFilter>('all');
  // Unread tracking: a record is NEW while DrugRadar first imported it within
  // the last 21 days (its `fs` date, not the regulatory date) and the user has
  // not opened it yet. Opened keys persist on the device.
  const SEEN_KEY = 'dr_seen_eu';
  const [seen, setSeen] = useState<Set<string>>(new Set());
  useEffect(() => { storeGet(SEEN_KEY).then((v) => { try { if (v) setSeen(new Set(JSON.parse(v))); } catch { /* ignore */ } }); }, []);
  const recKey = (m: EmaMedicine) => `${m.n}|${m.d}`;
  const isUnread = (m: EmaMedicine): boolean => {
    const first = m.fs || m.d;
    const ageDays = (Date.now() - new Date(first).getTime()) / 86_400_000;
    return Number.isFinite(ageDays) && ageDays <= 21 && !seen.has(recKey(m));
  };
  const markSeen = (m: EmaMedicine) => {
    const k = recKey(m);
    if (seen.has(k)) return;
    const next = new Set(seen); next.add(k); setSeen(next);
    storeSet(SEEN_KEY, JSON.stringify([...next].slice(-2000)));
  };

  const q = query.trim();
  const isWatched = !!q && !!watchedTerms?.some((w) => w.toLowerCase() === q.toLowerCase());
  // Curated disease-class matches for the compare card(s). A disease name yields
  // one; a molecular target (e.g. "PD-1", "CD20") can yield several classes.
  const diseases = onCompareDisease ? findDiseaseMatches(q) : [];

  // Lists render a page at a time; "Show more" reveals the rest, so a broad
  // search ("diabetes": ~150 hits) never silently drops the older medicines.
  const PAGE = 60;
  const [shown, setShown] = useState(PAGE);
  useEffect(() => setShown(PAGE), [query, filter, sub]);
  const approvedAll = useMemo(() => recentApprovals(query, filter, Infinity), [query, filter]);
  const approved = approvedAll.slice(0, shown);
  const expected = useMemo(() => pipeline(query, filter), [query, filter]);
  const goneAll = useMemo(() => withdrawn(query, filter, Infinity), [query, filter]);
  const gone = goneAll.slice(0, shown);
  const goneUnfiltered = useMemo(() => withdrawn(query, 'all', Infinity), [query]);
  // The query IS the name of a withdrawn/expired/refused product (e.g. "MACI"),
  // while the approved list still has fuzzy hits (macitentan…). Say so on top,
  // otherwise the real answer hides behind unrelated matches.
  const eq = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
  const exactGone = useMemo(
    () => goneUnfiltered.filter((m) => eq(m.n, query) || eq(m.n.replace(/\s*\(.*\)\s*$/, ''), query)),
    [goneUnfiltered, query]
  );
  const exactLive = useMemo(
    () => approvedAll.some((m) => eq(m.n, query)) || expected.some((m) => eq(m.n, query)),
    [approvedAll, expected, query]
  );
  // Cross-checks used to turn an empty result into guidance instead of a dead-end.
  const approvedUnfiltered = useMemo(() => recentApprovals(query, 'all', Infinity), [query]);
  const expectedUnfiltered = useMemo(() => pipeline(query, 'all'), [query]);
  // Every distinct EU-authorised medicine for the searched disease, whatever
  // its class — offered on demand next to the curated class card(s). Not for a
  // drug-name or target search, where "all medicines" would mean nothing.
  const phrases = useMemo(
    () => [q, ...diseases.flatMap((m) => [m.entity.name.replace(/\s*\(.*\)\s*$/, ''), ...m.entity.syn])],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [q, diseases.map((m) => m.entity.id).join()]
  );
  const allForDisease = useMemo(() => distinctMedicines(approvedUnfiltered, phrases), [approvedUnfiltered, phrases]);
  const isDrugQuery = approvedUnfiltered.some((m) => eq(m.n, q) || eq(m.inn || '', q) || eq(m.sub || '', q));
  const showAllCompare =
    sub === 'approved' && !!onCompareDisease && !!q && !isDrugQuery && !exactLive &&
    diseases.every((m) => !m.target && !m.viaTargetOnly) &&
    // A therapeutic-area word ("cancer": 150+ medicines) is not one disease.
    allForDisease.length >= 2 && allForDisease.length <= 60;
  const compareAll = () =>
    onCompareDisease!({
      id: `all:${q.toLowerCase()}`,
      name: `All EU medicines for “${q}”`,
      short: q,
      syn: [],
      cls: 'EU-authorised medicine',
      drugs: allForDisease.map((m) => ({
        b: m.n.replace(/\s*\(previously[^)]*\)\s*$/i, ''),
        g: m.inn || m.sub,
        co: m.holder || undefined,
        c: classForInn(m.inn || m.sub, m.atc),
        emad: m.d,
        emau: m.url || undefined,
        eu: (({ indication, indicationNote, therapeuticArea, emaFlags }) => ({ indication, indicationNote, therapeuticArea, emaFlags }))(approvalToDetail(m)),
      })),
    });

  const subTab = (active: boolean) =>
    `flex-1 flex items-center justify-center gap-1.5 py-2 text-sm font-semibold rounded-lg transition-colors ${
      active ? 'bg-white text-blue-600 shadow-sm' : 'text-slate-500'
    }`;

  // No catalogue applied yet: loading or unavailable — never "0 of 0" / "No
  // authorised medicines", which would be a false negative.
  if (!emaCatalogueLoaded()) {
    return dataState === 'unavailable' ? (
      <div role="alert" className="mx-4 my-10 rounded-2xl border border-amber-200 bg-amber-50 px-4 py-5 text-center">
        <p className="font-bold text-slate-900">EU catalogue unavailable right now</p>
        <p className="text-[13px] text-slate-600 mt-1 leading-relaxed">
          The EMA medicine list could not be loaded (no connection, or the download failed). This is not a search result —
          nothing has been removed.
        </p>
        {onRetryData && (
          <button onClick={onRetryData} className="mt-3 px-4 py-2 rounded-xl text-sm font-semibold bg-blue-600 text-white active:bg-blue-700">
            Try again
          </button>
        )}
      </div>
    ) : (
      <Loader message="Loading the EU catalogue…" />
    );
  }

  return (
    <div className="px-4">
      {/* Announce result counts to screen readers as the search/filter changes. */}
      <p className="sr-only" role="status" aria-live="polite">
        {sub === 'approved'
          ? `${approved.length} of ${approvedAll.length} approved EU medicines shown`
          : sub === 'expected'
            ? `${expected.length} expected EU medicines shown`
            : `${gone.length} of ${goneAll.length} withdrawn or refused EU medicines shown`}
      </p>
      {/* Approved | Expected */}
      <div className="flex bg-slate-100 rounded-xl p-1 mb-3">
        <button className={subTab(sub === 'approved')} onClick={() => setSub('approved')}>
          <CheckCircle2 size={15} /> Approved
        </button>
        <button className={subTab(sub === 'expected')} onClick={() => setSub('expected')}>
          <Hourglass size={15} /> Expected ({pipeline('', 'all').length})
        </button>
        {withdrawnCount() > 0 && (
          <button className={subTab(sub === 'withdrawn')} onClick={() => setSub('withdrawn')}>
            <Ban size={15} /> Withdrawn
          </button>
        )}
      </div>

      <EuSourceStatus check={labelCheck} />

      {/* Filter chips — Advanced therapy is the CAT remit, surfaced first. */}
      <div className="flex gap-2 overflow-x-auto pb-1 mb-3 hide-scrollbar" style={{ scrollbarWidth: 'none' }}>
        {FILTERS.map((f) => (
          <button
            key={f.key}
            onClick={() => setFilter(f.key)}
            className={`flex-shrink-0 inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-semibold border transition-colors ${
              filter === f.key
                ? 'bg-blue-600 text-white border-blue-600'
                : 'bg-slate-100 text-slate-700 border-slate-200 active:bg-slate-200'
            }`}
          >
            {f.key === 'atmp' && <Sparkles size={12} />}
            {f.key === 'prime' && <Star size={12} />}
            {f.key === 'gen' && <Pill size={12} />}
            {f.label}
          </button>
        ))}
      </div>

      {/* Curated disease drug-class comparison(s). One card for a disease name
          (e.g. "CML" -> its six TKIs); several when a molecular target such as
          "PD-1" or "CD20" spans multiple classes. */}
      {/* Drug-class comparison cards belong to the Approved view: they are built
          from authorised medicines and would sit oddly above withdrawn ones. */}
      {sub === 'approved' && diseases.length > 1 && (
        <p className="text-[13px] font-semibold text-emerald-800 mb-2">
          {diseases[0]?.target
            ? `${diseases.length} drug classes include ${diseases[0].target.label} agents`
            : `${diseases.length} drug classes match “${q}”`}
        </p>
      )}
      {sub === 'approved' && onCompareDisease && diseases.map((m) => (
        <div key={m.entity.id} className="mb-3">
          <DiseaseClassCard match={m} query={q} onCompare={onCompareDisease} />
        </div>
      ))}
      {showAllCompare && (
        <button
          onClick={compareAll}
          className="w-full inline-flex items-center justify-center gap-2 px-3 py-2 mb-3 rounded-lg text-xs font-semibold bg-white text-emerald-700 border border-emerald-200 active:bg-emerald-50 transition-colors"
        >
          <GitCompare size={13} /> Compare all {allForDisease.length} EU medicines for “{q}” — any drug class
        </button>
      )}

      {/* When filtering to generics, cite the official generic-medicine registers. */}
      {filter === 'gen' && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 mb-3 text-[11px] text-slate-500">
          <span className="font-semibold text-slate-600">Official generics registers:</span>
          {GENERIC_REGISTERS.map((r) => (
            <a
              key={r.uri}
              href={r.uri}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 text-blue-600 active:text-blue-800 font-medium"
            >
              {r.label} <ExternalLink size={11} className="shrink-0" />
            </a>
          ))}
        </div>
      )}

      {/* Follow this indication for on-device EU decision reminders. */}
      {q && onWatchIndication && sub !== 'withdrawn' && (
        isWatched ? (
          <div className="flex items-center gap-1.5 text-xs font-semibold text-green-700 bg-green-50 border border-green-200 rounded-lg px-3 py-2 mb-3">
            <BellRing size={13} className="shrink-0" /> Following “{q}” — you’ll be reminded of EU decisions.
          </div>
        ) : (
          <button
            onClick={() => onWatchIndication(q)}
            className="w-full inline-flex items-center justify-center gap-2 px-3 py-2 mb-3 rounded-lg text-xs font-semibold bg-indigo-50 text-indigo-700 border border-indigo-200 active:bg-indigo-100 transition-colors"
          >
            <BellRing size={13} /> Follow “{q}” for EU decision alerts
          </button>
        )
      )}

      {sub === 'approved' ? (
        <>
          <div className="flex items-start text-[11px] text-slate-500 leading-relaxed mb-3">
            <CheckCircle2 size={13} className="mr-1.5 mt-0.5 text-green-600 shrink-0" />
            <span>
              Centrally authorised EU medicines, most recent first. Source: EMA
              medicine data, snapshot {fmt(emaGeneratedDate())}.
            </span>
          </div>
          {approved.length === 0 ? (
            <SmartEmpty
              query={query}
              kind="approved"
              other={expected}
              gone={goneUnfiltered}
              onShowWithdrawn={() => setSub('withdrawn')}
              filterHidingCount={filter !== 'all' ? approvedUnfiltered.length : 0}
              onClearFilter={() => setFilter('all')}
              onShowOther={() => setSub('expected')}
              onSearchTrials={onSearchTrials}
              onSelect={onSelect}
            />
          ) : (
            <div className="space-y-3 animate-in fade-in slide-in-from-bottom-4 duration-500">
              {sub === 'approved' && !exactLive && exactGone.length > 0 && (
                <div className="bg-amber-50 border border-amber-200 rounded-2xl p-3">
                  <p className="text-[12px] text-amber-900 font-semibold mb-2 flex items-center gap-1.5">
                    <Ban size={13} /> “{q}” is not currently authorised in the EU — it is listed under Withdrawn. Below are other medicines matching “{q}”.
                  </p>
                  {exactGone.slice(0, 2).map((m) => (
                    <WithdrawnCard key={`x-${m.n}-${m.e}`} m={m} onClick={() => onSelect(goneToDetail(m))} />
                  ))}
                </div>
              )}
              {approved.map((m) => (
                <ApprovedCard
                  key={`${m.n}-${m.d}`}
                  m={m}
                  isNew={isUnread(m)}
                  onClick={() => { markSeen(m); onSelect(approvalToDetail(m)); }}
                />
              ))}
              <ShowMore shown={approved.length} total={approvedAll.length} onMore={() => setShown(shown + PAGE)} />
            </div>
          )}
        </>
      ) : sub === 'expected' ? (
        <>
          <div className="flex items-start text-[11px] text-slate-600 leading-relaxed mb-3 bg-indigo-50 border border-indigo-200 rounded-lg p-2">
            <Info size={13} className="mr-1.5 mt-0.5 text-indigo-500 shrink-0" />
            <span>
              Medicines with a <strong>positive CHMP opinion awaiting the European Commission decision</strong>.
              The date shown is DrugRadar's estimate (opinion + 67 days, the legal period after EMA
              transmits its recommendation) — not an official timetable. Negative opinions are listed under Withdrawn. Checked daily against the EU Union Register: a medicine the Commission has already authorised moves to Approved with its decision date, even before EMA updates its own record.
            </span>
          </div>
          {expected.length === 0 ? (
            <SmartEmpty
              query={query}
              kind="expected"
              other={approved}
              gone={goneUnfiltered}
              onShowWithdrawn={() => setSub('withdrawn')}
              filterHidingCount={filter !== 'all' ? expectedUnfiltered.length : 0}
              onClearFilter={() => setFilter('all')}
              onShowOther={() => setSub('approved')}
              onSearchTrials={onSearchTrials}
              onSelect={onSelect}
            />
          ) : (
            <div className="space-y-3 animate-in fade-in slide-in-from-bottom-4 duration-500">
              {expected.map((m) => (
                <ExpectedCard key={`${m.n}-${m.op}`} m={m} onClick={() => onSelect(pipelineToDetail(m))} />
              ))}
            </div>
          )}
        </>
      ) : (
        <>
          <div className="flex items-start text-[11px] text-slate-600 leading-relaxed mb-3 bg-amber-50 border border-amber-200 rounded-lg p-2">
            <Info size={13} className="mr-1.5 mt-0.5 text-amber-600 shrink-0" />
            <span>
              Medicines that are <strong>no longer authorised in the EU, or never were</strong>:
              marketing authorisation withdrawn, expired, lapsed, revoked or suspended,
              application refused or withdrawn by the applicant, or a <strong>negative CHMP opinion</strong>
              (a recommendation to refuse; the Commission decision may still be pending). Each card
              names the event and its date. Most recent event first.
              Source: EMA medicine data, snapshot {fmt(emaGeneratedDate())}.
            </span>
          </div>
          {gone.length === 0 ? (
            <div className="text-center py-10 text-slate-500 text-sm">
              <Ban size={28} className="mx-auto mb-2 text-slate-300" />
              {q ? (
                <>
                  No withdrawn or refused EU medicine matches “{q}”
                  {filter !== 'all' && goneUnfiltered.length > 0 && (
                    <> with this filter — <button className="text-blue-600 font-semibold" onClick={() => setFilter('all')}>show all {goneUnfiltered.length}</button></>
                  )}.
                </>
              ) : (
                'No withdrawn or refused EU medicines in this snapshot.'
              )}
            </div>
          ) : (
            <div className="space-y-3 animate-in fade-in slide-in-from-bottom-4 duration-500">
              {gone.map((m) => (
                <WithdrawnCard key={`${m.n}-${m.e}-${m.st}`} m={m} onClick={() => onSelect(goneToDetail(m))} />
              ))}
              <ShowMore shown={gone.length} total={goneAll.length} onMore={() => setShown(shown + PAGE)} />
            </div>
          )}
        </>
      )}
    </div>
  );
};

// An empty result is a signal, not a dead-end. When a disease has no EU match
// we say so plainly, then route the user to whatever *might* help: the other
// EMA list (pending opinions / authorised), a hidden filter, or clinical trials.
//
// The most common — and most misleading — case is searching the Approved list
// for a medicine that has just cleared CHMP: the press coverage says "EMA
// recommends approval", but the EU marketing authorisation only exists once the
// Commission decides. Rather than report a bare "no match" we name the medicine,
// give its opinion date and the estimated EC decision, and show the card itself.
const SmartEmpty: React.FC<{
  query: string;
  kind: 'approved' | 'expected';
  /** Matches for the same query in the OTHER list — the actual records, so we can name them. */
  other: Array<EmaMedicine | EmaPipelineItem>;
  /** Matches among medicines no longer (or never) authorised — named so the
   *  answer to "why is Skysona not here?" is on this screen. */
  gone?: EmaGoneItem[];
  filterHidingCount: number;
  onClearFilter: () => void;
  onShowOther: () => void;
  onShowWithdrawn?: () => void;
  onSearchTrials: (q: string) => void;
  onSelect: (d: DrugDetailData) => void;
}> = ({ query, kind, other, gone, filterHidingCount, onClearFilter, onShowOther, onShowWithdrawn, onSearchTrials, onSelect }) => {
  const q = query.trim();
  const otherCount = other.length;
  const goneArr: EmaGoneItem[] = gone ?? [];
  // Searching Approved, but the query DOES match one or more pending opinions.
  const pendingHit = kind === 'approved' && otherCount > 0;
  const pending = pendingHit ? (other as EmaPipelineItem[]) : [];
  const first = pending[0];
  // No authorised or pending match, but the name IS in the EMA record as a
  // withdrawn / expired / refused product.
  const goneHit = !!q && !pendingHit && goneArr.length > 0;
  const g0 = goneArr[0];

  const headline = !q
    ? kind === 'approved' ? 'No authorised medicines.' : 'No pending EU decisions.'
    : pendingHit
      ? `Not authorised in the EU yet — but a decision is pending.`
      : goneHit
        ? `Not currently authorised in the EU.`
        : kind === 'approved'
          ? `No EU-authorised medicine matches “${q}”.`
          : `No pending EU decision matches “${q}”.`;

  const btn = 'w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl text-sm font-semibold transition-colors';

  // The named explanation for the "just got a CHMP opinion" case.
  const explain = pendingHit ? (
    pending.length === 1 ? (
      <>
        <strong>{first.n}</strong>
        {first.inn ? ` (${first.inn})` : ''} received a <strong>positive CHMP opinion</strong> on{' '}
        {fmt(first.op)}. That is a recommendation, not an authorisation — the European
        Commission decision that actually grants the EU marketing authorisation is
        expected around <strong>{fmt(estimatedDecisionDate(first.op))}</strong>.
      </>
    ) : (
      <>
        {pending.length} medicines matching “{q}” hold a <strong>positive CHMP opinion</strong> and
        are awaiting the European Commission decision that grants the EU marketing
        authorisation. A CHMP opinion is a recommendation, not an authorisation.
      </>
    )
  ) : goneHit ? (
    goneArr.length === 1 ? (
      <>
        <strong>{g0.n}</strong>{g0.inn ? ` (${g0.inn.length > 60 ? g0.inn.slice(0, 57) + '…' : g0.inn})` : ''}: EU status{' '}
        <strong>{g0.st.toLowerCase()}</strong>
        {g0.e ? (g0.ex ? ` (last EC decision ${fmt(g0.e)})` : ` on ${fmt(g0.e)}`) : ' (EMA records no date)'}
        {g0.d ? `, originally authorised ${fmt(g0.d)}` : ''}. It is listed under Withdrawn.
      </>
    ) : (
      <>
        {goneArr.length} medicines matching “{q}” are recorded by EMA as withdrawn, expired,
        refused or with the application withdrawn. They are listed under Withdrawn.
      </>
    )
  ) : q ? (
    <>
      This searches the official EMA catalogue — an empty result usually means no
      centrally authorised EU medicine carries this indication yet. Older medicines
      approved nationally (e.g. by AIFA in Italy or BfArM in Germany) are not in the
      EMA catalogue — check your national medicines register.
    </>
  ) : null;

  return (
    <div className={pendingHit || goneHit ? 'py-4' : 'text-center py-10 px-6'}>
      <div className={pendingHit || goneHit ? 'text-center' : ''}>
        <div
          className={`w-14 h-14 rounded-full flex items-center justify-center mx-auto mb-3 ${
            pendingHit ? 'bg-indigo-100' : goneHit ? 'bg-amber-100' : 'bg-slate-100'
          }`}
        >
          {pendingHit ? (
            <Hourglass className="text-indigo-600 w-7 h-7" />
          ) : goneHit ? (
            <Ban className="text-amber-700 w-7 h-7" />
          ) : (
            <CalendarClock className="text-slate-400 w-7 h-7" />
          )}
        </div>
        <p className="text-slate-700 text-sm font-semibold">{headline}</p>
        {explain && (
          <p className={`text-slate-600 text-xs mt-1.5 leading-relaxed mx-auto ${pendingHit ? 'max-w-sm' : 'max-w-xs text-slate-500'}`}>
            {explain}
          </p>
        )}
      </div>

      {/* Show the pending medicine(s) themselves — tappable, same card as the
          Expected tab, so the answer is here rather than one navigation away. */}
      {pendingHit && (
        <div className="space-y-3 mt-4">
          {pending.slice(0, 3).map((m) => (
            <ExpectedCard key={`${m.n}-${m.op}`} m={m} onClick={() => onSelect(pipelineToDetail(m))} />
          ))}
        </div>
      )}
      {goneHit && (
        <div className="space-y-3 mt-4">
          {goneArr.slice(0, 3).map((m) => (
            <WithdrawnCard key={`${m.n}-${m.e}-${m.st}`} m={m} onClick={() => onSelect(goneToDetail(m))} />
          ))}
        </div>
      )}

      <div className={`mt-5 space-y-2 mx-auto ${pendingHit || goneHit ? 'max-w-sm' : 'max-w-xs'}`}>
        {filterHidingCount > 0 && (
          <button onClick={onClearFilter} className={`${btn} bg-amber-100 text-amber-800 active:bg-amber-200`}>
            Clear filter — {filterHidingCount} hidden match{filterHidingCount === 1 ? '' : 'es'}
          </button>
        )}
        {goneHit && goneArr.length > 3 && onShowWithdrawn && (
          <button onClick={onShowWithdrawn} className={`${btn} bg-amber-100 text-amber-800 active:bg-amber-200`}>
            See all {goneArr.length} withdrawn or refused →
          </button>
        )}
        {otherCount > (pendingHit ? 3 : 0) && (
          <button onClick={onShowOther} className={`${btn} bg-indigo-100 text-indigo-700 active:bg-indigo-200`}>
            {kind === 'approved'
              ? pendingHit
                ? `See all ${otherCount} pending EU decisions →`
                : `${otherCount} expected (EC decision pending) →`
              : `${otherCount} already authorised →`}
          </button>
        )}
        {q && (
          <button onClick={() => onSearchTrials(q)} className={`${btn} bg-blue-600 text-white active:bg-blue-700`}>
            <FlaskConical size={15} /> Search clinical trials for “{q}”
          </button>
        )}
      </div>
    </div>
  );
};

export default EuropeView;
