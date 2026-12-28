import React, { useEffect, useState } from 'react';
import { useScrollLock } from '../services/scrollLock';
import { useMediaQuery } from '../services/useMediaQuery';
import { DrugDetailData } from '../types';
import { drugKey } from '../services/notes';
import EmaBadges from './EmaBadges';
import IndicationFacets from './IndicationFacets';
import EuExtensions from './EuExtensions';
import AccessStatus from './AccessStatus';
import DrugNotes from './DrugNotes';
import {
  X, Activity, Pill, Building2, Calendar, Globe, FlaskConical, ExternalLink,
  Sparkles, Hourglass, Stethoscope, GitCompare, Check, Share, FileText, FileDown, Loader2, Crosshair,
} from 'lucide-react';
import { describeUsApproval } from '../services/usApproval';
import { flagStageOf } from '../services/emaFlags';
import { euOutlookOf } from '../services/euOutlook';
import { registerEndOf } from '../services/euRegister';
import { EuAnnexInfo, euAnnexFor } from '../services/euLabelSource';
import { fdaLinkFor } from '../services/drugsAtFda';
import { targetsOf } from '../services/targetAgents';
import { preloadPdfLibrary, saveDrugPdf } from '../services/drugPdf';
import { noteUse } from '../services/appReview';

interface DrugDetailProps {
  data: DrugDetailData;
  onClose: () => void;
  onViewTrials: (query: string) => void;
  onOpenGlossary: (glossaryId?: string) => void;
  onToggleCompare?: (data: DrugDetailData) => void;
  inCompare?: boolean;
  onCompareEuUs?: () => void;
  /** Button text for the EU/US comparison; tells the reader when the US label is a different product. */
  euUsButtonLabel?: string;
}

const formatPretty = (val?: string): string => {
  if (!val) return '—';
  if (!/^\d{4}-\d{2}/.test(val)) return val; // 'N/A', 'Not in EMA', etc.
  const d = new Date(val.length === 7 ? `${val}-01` : val);
  if (isNaN(d.getTime())) return val;
  return d.toLocaleDateString('en-GB', { year: 'numeric', month: 'short', day: 'numeric' });
};

// Colour of the approval → label hand-over line (services/labelQueue.ts).
const LABEL_STATUS_CLS: Record<NonNullable<DrugDetailData['labelStatus']>, string> = {
  pending: 'text-amber-700',
  available: 'text-blue-700',
  verified: 'text-emerald-700',
};

// Map the free-text badge on the detail header to a glossary entry, so tapping
// the badge explains it — mirrors the tappable EMA flag pills.
const badgeGlossaryId = (badge?: string): string | undefined => {
  if (!badge) return undefined;
  if (badge.startsWith('Novel')) return 'novel';
  if (badge.startsWith('CHMP')) return 'chmp';
  if (badge.startsWith('351(k)')) return '351k';
  if (badge.startsWith('Advanced therapy')) return 'atmp';
  return undefined;
};

// Plain-text summary for the system share sheet (colleague-friendly, sourced).
const shareText = (d: DrugDetailData): string => {
  const lines = [
    `${d.brandName}${d.genericName && d.genericName !== '—' ? ` (${d.genericName})` : ''}`,
  ];
  if (d.statusNote && !/^Conditional MA converted/.test(d.statusNote)) lines.push(`EU status: ${d.statusNote}${d.emaApprovalDate && /^\d/.test(d.emaApprovalDate) ? ` (originally authorised ${d.emaApprovalDate})` : ''}`);
  else if (d.expectedDecision) lines.push(`EU decision expected ~${d.expectedDecision} (estimate: positive CHMP opinion + 67 days; European Commission decision pending)`);
  else if (d.emaApprovalDate && /^\d/.test(d.emaApprovalDate)) lines.push(`EU marketing authorisation: ${d.emaApprovalDate}${d.statusNote ? ` (${d.statusNote})` : ''}${d.sourceNote ? ` (${d.sourceNote})` : ''}`);
  else if (d.emaApprovalDate && /^Same substance/.test(d.emaApprovalDate)) lines.push(`EU: ${d.emaApprovalDate} — not this product`);
  const ended = registerEndOf(d, (iso) => iso);
  if (ended) lines.push(`${ended.text} ${ended.url}`);
  const outlook = euOutlookOf(d);
  if (outlook) lines.push(`EU: not authorised — ${outlook.text}${outlook.date ? ` (${outlook.date})` : ''}`);
  if (d.badge) lines.push(`Type: ${d.badge}`);
  const mech = targetsOf(d.genericName);
  if (mech.length && !d.drugClass?.startsWith('Acts on')) lines.push(`Mechanism: acts on ${mech.join(', ')}`);
  const us = describeUsApproval(d, (iso) => iso);
  if (us.state !== 'none') lines.push(`US (FDA): ${us.text}${us.state === 'substance' ? ' — not this product' : us.state === 'related' ? ' — may be another formulation' : ''}`);
  if (d.company) lines.push(`Company: ${d.company}`);
  if (d.indication) lines.push(`${d.indicationLabel || 'Indication'}: ${d.indication}`);
  if (d.indicationAbbreviated) lines.push(d.indicationAbbreviated);
  if (d.emaUrl) lines.push(d.emaUrl);
  lines.push(
    '— via DrugRadar. Public EMA/FDA data; informational only, not medical advice. Dates may be estimates — verify against the SmPC / EPAR or FDA label.'
  );
  return lines.join('\n');
};

const Row: React.FC<{ icon: React.ReactNode; label: string; children: React.ReactNode }> = ({ icon, label, children }) => (
  <div className="flex items-start text-sm text-slate-700">
    <span className="mr-2.5 mt-0.5 text-slate-400 shrink-0">{icon}</span>
    <div>
      <span className="block text-xs font-semibold text-slate-500 uppercase tracking-wider mb-0.5">{label}</span>
      <span className="leading-snug">{children}</span>
    </div>
  </div>
);

/**
 * The drug detail body — shared by the phone modal (below) and the iPad detail
 * pane (rendered directly in App). Contains no overlay/positioning of its own.
 */
export const DrugDetailContent: React.FC<{
  data: DrugDetailData;
  onViewTrials: (query: string) => void;
  onOpenGlossary: (glossaryId?: string) => void;
  onToggleCompare?: (data: DrugDetailData) => void;
  inCompare?: boolean;
  onCompareEuUs?: () => void;
  euUsButtonLabel?: string;   // caption of the EU ↔ US label-comparison button (App decides which side is missing)
}> = ({ data, onViewTrials, onOpenGlossary, onToggleCompare, inCompare, onCompareEuUs, euUsButtonLabel }) => {
  const trialQuery = data.genericName && data.genericName !== '—' ? data.genericName : data.brandName;
  const hasEma = !!data.emaApprovalDate && /^\d/.test(data.emaApprovalDate);
  const outlook = euOutlookOf(data);
  const ended = registerEndOf(data, formatPretty);
  // EU wording taken from a Commission decision annex instead of EMA's PDF: says so.
  const [annex, setAnnex] = useState<EuAnnexInfo | null>(null);
  useEffect(() => {
    let on = true;
    setAnnex(null);
    euAnnexFor({ emaUrl: data.emaUrl, indicationNote: data.indicationNote }).then((a) => { if (on) setAnnex(a); }).catch(() => undefined);
    return () => { on = false; };
  }, [data.emaUrl, data.indicationNote]);
  const usInfo = describeUsApproval(data, formatPretty);
  const fdaLink = fdaLinkFor(data.brandName, data.applicationNumber || usInfo.app);
  const badgeId = badgeGlossaryId(data.badge);
  const [pdfState, setPdfState] = useState<'idle' | 'working' | 'failed'>('idle');

  useEffect(() => {
    preloadPdfLibrary();
    setPdfState('idle');
  }, [data]);

  const handleSavePdf = async () => {
    if (pdfState === 'working') return;
    setPdfState('working');
    const ok = await saveDrugPdf(data);
    if (ok) void noteUse('pdf');
    setPdfState(ok ? 'idle' : 'failed');
  };

  return (
    <>
      <div className="flex items-start space-x-3 mb-5 pr-8">
        <div className="p-2.5 bg-blue-50 rounded-xl text-blue-600 shrink-0">
          <Pill size={22} />
        </div>
        <div className="min-w-0">
          <h2 className="text-xl font-bold text-slate-900 leading-tight">{data.brandName}</h2>
          <p className="text-sm text-slate-500 font-medium mt-0.5">{data.genericName}</p>
          {data.badge &&
            (badgeId ? (
              <button
                type="button"
                onClick={() => onOpenGlossary(badgeId)}
                className="inline-flex items-center mt-2 px-2 py-0.5 rounded-md bg-indigo-50 text-indigo-700 border border-indigo-200 text-[10px] font-bold uppercase tracking-wider active:opacity-70"
                aria-label={`What is ${data.badge}?`}
              >
                {data.badge.startsWith('Novel') && <Sparkles size={10} className="mr-1" />}
                {data.badge.startsWith('CHMP') && <Hourglass size={10} className="mr-1" />}
                {data.badge}
              </button>
            ) : (
              <span className="inline-flex items-center mt-2 px-2 py-0.5 rounded-md bg-indigo-50 text-indigo-700 border border-indigo-200 text-[10px] font-bold uppercase tracking-wider">
                {data.badge}
              </span>
            ))}
          {data.emaFlags && <EmaBadges flags={data.emaFlags} stage={flagStageOf(data)} className="mt-2" onSelect={onOpenGlossary} />}
        </div>
      </div>

      {/* Expected EU marketing authorisation (EC decision pending after CHMP opinion). */}
      {data.expectedDecision && (
        <div className="mb-4 bg-indigo-50 border border-indigo-200 rounded-2xl p-4">
          <p className="text-[10px] uppercase tracking-wider text-indigo-500 font-semibold mb-1 flex items-center">
            <Hourglass size={12} className="mr-1" /> Marketing authorisation expected
          </p>
          <p className="text-lg font-bold text-indigo-800 leading-none">{formatPretty(data.expectedDecision)}</p>
          <p className="text-[11px] text-indigo-600 mt-1.5 leading-snug">
            Estimated European Commission decision, ≈67 days after the CHMP
            opinion{data.opinionDate ? ` of ${formatPretty(data.opinionDate)}` : ''}. The
            decision has not been made yet — the date and outcome may change.
          </p>
        </div>
      )}

      {/* No-longer-authorised EU medicine: say what happened and when, up front. */}
      {data.statusNote && !/^Conditional MA converted/.test(data.statusNote) && (
        <div className="mb-4 bg-amber-50 border border-amber-200 rounded-2xl p-4">
          <p className="text-[10px] uppercase tracking-wider text-amber-700 font-semibold mb-1">
            EU status
          </p>
          <p className="text-lg font-bold text-amber-900 leading-none">{data.statusNote.replace(/ (\d{4}-\d{2}-\d{2})$/, (_, d) => ' · ' + formatPretty(d))}</p>
          {!/\d{4}-\d{2}-\d{2}$/.test(data.statusNote) && (
            <p className="text-[11px] text-amber-800 mt-1">EMA records no date for this event.</p>
          )}
          <p className="text-[11px] text-amber-800 mt-1.5 leading-snug">
            This medicine is not currently authorised in the EU. Status and date as
            recorded in the EMA medicine data{data.emaApprovalDate && /^\d/.test(data.emaApprovalDate) ? `; originally authorised ${formatPretty(data.emaApprovalDate)}` : ''}.
          </p>
        </div>
      )}

      {/* EMA's table and the Commission's register disagree: both are told. */}
      {ended && (
        <div className="mb-4 bg-amber-50 border border-amber-200 rounded-2xl p-4">
          <p className="text-[10px] uppercase tracking-wider text-amber-700 font-semibold mb-1">EU status</p>
          <p className="text-base font-bold text-amber-900 leading-snug">{ended.short}</p>
          <p className="text-[11px] text-amber-800 mt-1.5 leading-snug">
            {ended.text}{' '}
            <a href={ended.url} target="_blank" rel="noopener noreferrer" className="font-semibold underline">Register entry</a>
          </p>
        </div>
      )}

      {/* New or changed EU uses (CHMP opinion) that the label below does not carry yet. */}
      {!(data.statusNote && !/^Conditional MA converted/.test(data.statusNote)) && <EuExtensions emaUrl={data.emaUrl} />}

      {/* Structured facets parsed from the approved indication text. */}
      <IndicationFacets indication={data.indicationFull || data.indication} notApproved={!!data.indicationLabel} summary={data.indicationSource === 'summary'} />

      <div className="space-y-3.5">
        {data.indication && (
          <Row icon={<Activity size={18} />} label={data.indicationLabel || (data.indicationSource === 'summary' ? 'Indication (summary)' : 'Indication')}>
            <span className="whitespace-pre-line">{data.indicationFull || data.indication}</span>
            {data.indicationNote && (
              <span className="block text-[11px] text-slate-500 mt-1">{data.indicationNote}</span>
            )}
            {annex && (
              <span className={`block text-[11px] mt-1 ${annex.newer ? 'text-amber-700' : 'text-slate-500'}`}>
                {annex.text}{' '}
                {annex.newer && data.emaUrl && <a href={data.emaUrl} target="_blank" rel="noopener noreferrer" className="font-semibold underline">EMA page</a>}
              </span>
            )}
            {data.indicationAbbreviated && (
              <span className="block text-[11px] text-amber-700 mt-1">
                {data.indicationAbbreviated}{' '}
                {data.emaUrl && <a href={data.emaUrl} target="_blank" rel="noopener noreferrer" className="font-semibold underline">Read the CHMP opinion</a>}
              </span>
            )}
            {data.indicationConflict && (
              <span className="block text-[11px] text-amber-700 mt-1">{data.indicationConflict}</span>
            )}
            {data.indicationSource === 'summary' && (
              <span className="block text-[11px] text-amber-700 mt-1">Summarised by DrugRadar from the FDA approval; eligibility criteria (genotype, age, prior therapy, diagnostics) may be shortened — the full label is authoritative.</span>
            )}
            {data.labelStatusNote && (
              <span className={`block text-[11px] mt-1 ${LABEL_STATUS_CLS[data.labelStatus || 'pending']}`}>{data.labelStatusNote}</span>
            )}
          </Row>
        )}
        {/* Tracked hand-over with no indication text at all yet (approval known, label not published). */}
        {!data.indication && data.labelStatusNote && (
          <Row icon={<Activity size={18} />} label="Indication">
            <span className={`block text-[11px] ${LABEL_STATUS_CLS[data.labelStatus || 'pending']}`}>{data.labelStatusNote}</span>
          </Row>
        )}
        {data.therapeuticArea && (
          <Row icon={<Stethoscope size={18} />} label="Therapeutic Area">
            {data.therapeuticArea.split(';').map((a) => a.trim()).filter(Boolean).join(' · ')}
          </Row>
        )}
        {data.drugClass && <Row icon={<Pill size={18} />} label="Drug Class">{data.drugClass}</Row>}
        {/* Molecular target(s), from DrugRadar's target table — shown unless the
            class line above already says it (rows of an all-class comparison). */}
        {(() => {
          const t = targetsOf(data.genericName);
          return t.length > 0 && !data.drugClass?.startsWith('Acts on') ? (
            <Row icon={<Crosshair size={18} />} label="Mechanism">Acts on {t.join(', ')}</Row>
          ) : null;
        })()}
        {data.company && <Row icon={<Building2 size={18} />} label="Company">{data.company}</Row>}
        <div className="grid grid-cols-2 gap-3 pt-1">
          <div className="bg-slate-50 rounded-xl p-3">
            <p className="text-[10px] uppercase tracking-wider text-slate-500 font-semibold mb-1 flex items-center">
              <Calendar size={12} className="mr-1" /> FDA Approval
            </p>
            <p className={`text-sm font-bold ${usInfo.state === 'approved' || usInfo.state === 'undated' || usInfo.state === 'related' ? 'text-slate-800' : 'text-slate-400'}`}>
              {usInfo.state === 'none' ? 'Not in app data' : usInfo.text.replace(/^Approved (?=\d)/, '')}
            </p>
          </div>
          <div className="bg-slate-50 rounded-xl p-3">
            <p className="text-[10px] uppercase tracking-wider text-slate-500 font-semibold mb-1 flex items-center">
              <Globe size={12} className="mr-1" /> EMA Approval
            </p>
            <p className={`text-sm font-bold ${hasEma ? 'text-slate-800' : 'text-slate-400'}`}>
              {hasEma ? formatPretty(data.emaApprovalDate) : data.emaApprovalDate || '—'}
              {data.statusNote && /^Conditional MA converted/.test(data.statusNote) && (
                <span className="block text-[11px] font-normal text-slate-500 mt-0.5">conditional at grant · converted to full MA {formatPretty(data.statusNote.replace(/^.* /, ''))}</span>
              )}
              {ended && <span className="block text-[11px] font-semibold text-amber-800 leading-snug mt-0.5">{ended.short}</span>}
              {data.sourceNote && (
                <span className="block text-[11px] font-normal text-slate-500 mt-0.5">{data.sourceNote}</span>
              )}
              {outlook && (
                <span className="block text-[11px] font-semibold text-amber-800 leading-snug mt-0.5">
                  {outlook.text}{outlook.date ? ` · ${formatPretty(outlook.date)}` : ''}
                  {outlook.url && <>{' '}<a href={outlook.url} target="_blank" rel="noopener noreferrer" className="underline">EMA page</a></>}
                </span>
              )}
            </p>
          </div>
        </div>
      </div>

      {/* Cross-link to the Pipeline tab — the key unifying action. */}
      <button
        onClick={() => onViewTrials(trialQuery)}
        className="w-full mt-6 py-3.5 bg-blue-600 text-white font-semibold rounded-xl active:bg-blue-700 transition-colors flex items-center justify-center gap-2"
      >
        <FlaskConical size={18} /> See Phase 3 trials
      </button>

      {onCompareEuUs && (
        <button
          onClick={onCompareEuUs}
          className="w-full mt-3 py-3.5 bg-sky-50 text-sky-700 font-semibold rounded-xl border border-sky-200 active:bg-sky-100 transition-colors flex items-center justify-center gap-2"
        >
          <FileText size={18} /> {euUsButtonLabel || 'Compare EU & US label'}
        </button>
      )}

      <div className="flex gap-2 mt-3">
        {onToggleCompare && (
          <button
            onClick={() => onToggleCompare(data)}
            className={`flex-1 py-3 font-semibold rounded-xl transition-colors flex items-center justify-center gap-2 border ${
              inCompare
                ? 'bg-emerald-50 text-emerald-700 border-emerald-200 active:bg-emerald-100'
                : 'bg-white text-slate-700 border-slate-200 active:bg-slate-50'
            }`}
          >
            {inCompare ? <Check size={18} /> : <GitCompare size={18} />}
            {inCompare ? 'In comparison' : 'Compare'}
          </button>
        )}
        {/* System share sheet (iOS/WKWebView + modern browsers only). */}
        {typeof navigator !== 'undefined' && typeof navigator.share === 'function' && (
          <button
            onClick={() => {
              navigator.share({ title: data.brandName, text: shareText(data) }).catch(() => {
                /* user cancelled the sheet — nothing to do */
              });
            }}
            className="flex-1 py-3 font-semibold rounded-xl transition-colors flex items-center justify-center gap-2 border bg-white text-slate-700 border-slate-200 active:bg-slate-50"
          >
            <Share size={18} /> Share
          </button>
        )}
      </div>

      {/* One-page fact sheet of this medicine: save to Files, print, or send. */}
      <button
        onClick={handleSavePdf}
        disabled={pdfState === 'working'}
        className="w-full mt-3 py-3 font-semibold rounded-xl transition-colors flex items-center justify-center gap-2 border bg-white text-slate-700 border-slate-200 active:bg-slate-50 disabled:opacity-60"
      >
        {pdfState === 'working' ? <Loader2 size={18} className="animate-spin" /> : <FileDown size={18} />}
        {pdfState === 'working' ? 'Creating PDF…' : 'Save as PDF'}
      </button>
      {pdfState === 'failed' && (
        <p role="alert" className="text-xs text-red-600 text-center mt-1.5">
          The PDF could not be created. Please try again.
        </p>
      )}

      <div className="flex flex-col gap-2 mt-3">
        <a
          href={fdaLink.url}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center justify-center text-sm font-semibold text-blue-600 active:text-blue-800 py-2"
        >
          {fdaLink.label} <ExternalLink size={13} className="ml-1.5" />
        </a>
        {data.emaUrl && (
          <a
            href={data.emaUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center justify-center text-sm font-semibold text-blue-600 active:text-blue-800 py-2"
          >
            View EMA medicine page <ExternalLink size={13} className="ml-1.5" />
          </a>
        )}
        {annex?.url && (
          <a
            href={annex.url}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center justify-center text-sm font-semibold text-blue-600 active:text-blue-800 py-2"
          >
            View European Commission annex (SmPC) <ExternalLink size={13} className="ml-1.5" />
          </a>
        )}
      </div>

      {/* Access-status ladder: regulatory ≠ reimbursed ≠ available. */}
      <AccessStatus data={data} />

      {/* Private on-device note for this drug. */}
      <DrugNotes noteKey={drugKey(data)} />
    </>
  );
};

/** Phone/compact modal wrapper around the shared content. */
const DrugDetail: React.FC<DrugDetailProps> = ({ data, onClose, onViewTrials, onOpenGlossary, onToggleCompare, inCompare, onCompareEuUs, euUsButtonLabel }) => {
  // Close on Escape.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);
  // Lock the page behind the sheet — only where the sheet is shown. From 800px
  // up (iPad, Mac, desktop browser) this wrapper is hidden (`pad:hidden`) and the
  // detail sits in the side pane beside the list: pinning the page there froze
  // the whole result list for as long as a medicine was selected.
  const sheetShown = !useMediaQuery('(min-width: 800px)');
  useScrollLock(sheetShown);
  // Once the sheet is scrolled past its title, a slim bar keeps the medicine's
  // name (and the close button) in view — further down (access status, HTA
  // sources, notes) it was no longer clear which medicine the section is for.
  const [pinTitle, setPinTitle] = useState(false);

  return (
    <div role="dialog" aria-modal="true" aria-label="Medicine detail"
      className="fixed inset-0 z-50 flex items-end justify-center bg-slate-900/40 backdrop-blur-sm sm:items-center p-0 sm:p-4 pad:hidden"
      onClick={onClose}
    >
      <div
        className="bg-white rounded-t-3xl sm:rounded-3xl p-6 w-full sm:max-w-md max-h-[88vh] overflow-y-auto overscroll-contain shadow-2xl relative animate-in slide-in-from-bottom-4 duration-300 pb-[calc(env(safe-area-inset-bottom)+1.5rem)]"
        onClick={(e) => e.stopPropagation()}
        onScroll={(e) => setPinTitle((e.currentTarget as HTMLDivElement).scrollTop > 110)}
      >
        {/* no negative top margin: with height 0 it would pull the whole sheet up */}
        <div className="sticky -top-6 z-20 -mx-6 h-0">
          {pinTitle && (
            <div className="bg-white/95 backdrop-blur-xl border-b border-slate-100 rounded-t-3xl pl-6 pr-3 py-2 flex items-center gap-2 min-w-0">
              <span className="font-bold text-slate-900 truncate">{data.brandName}</span>
              {data.genericName && data.genericName !== '—' && data.genericName.toLowerCase() !== data.brandName.toLowerCase() && (
                <span className="text-xs text-slate-500 truncate">{data.genericName}</span>
              )}
              <button onClick={onClose} className="ml-auto shrink-0 p-2 text-slate-400 hover:text-slate-600 bg-slate-50 rounded-full" aria-label="Close">
                <X size={18} />
              </button>
            </div>
          )}
        </div>
        <button
          onClick={onClose}
          className="absolute top-4 right-4 p-2 text-slate-400 hover:text-slate-600 bg-slate-50 rounded-full z-10"
          aria-label="Close"
        >
          <X size={18} />
        </button>
        <DrugDetailContent
          data={data}
          onViewTrials={onViewTrials}
          onOpenGlossary={onOpenGlossary}
          onToggleCompare={onToggleCompare}
          inCompare={inCompare}
          onCompareEuUs={onCompareEuUs} euUsButtonLabel={euUsButtonLabel}
        />
      </div>
    </div>
  );
};

export default DrugDetail;
