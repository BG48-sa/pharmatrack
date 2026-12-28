import React, { useEffect } from 'react';
import { useScrollLock } from '../services/scrollLock';
import { DrugDetailData } from '../types';
import { parseIndication } from '../services/indicationParser';
import { drugKey } from '../services/notes';
import { GitCompare, X, FileText } from 'lucide-react';
import { describeUsApproval } from '../services/usApproval';
import { flagStageOf, flagSuffix } from '../services/emaFlags';
import { euOutlookOf } from '../services/euOutlook';
import { registerEndOf } from '../services/euRegister';

/**
 * Side-by-side comparison of two-to-many drugs. Reads the same normalised
 * DrugDetailData the detail sheet uses, so any drugs from any tab compare on
 * regulatory status, dates, indication facets and company. The indication row
 * is a short snapshot; `onViewLabel` opens the full SmPC / USPI for one drug.
 */
interface Props {
  items: DrugDetailData[];
  onClose: () => void;
  onRemove: (key: string) => void;
  /** How many of the compared drugs have a bundled full-text label. */
  labelCount?: number;
  /** Open the full-text labels (SmPC / USPI) of ALL compared drugs side by side. */
  onCompareLabels?: () => void;
}

const fmt = (val?: string): string => {
  if (!val) return '—';
  if (!/^\d{4}-\d{2}/.test(val)) return val;
  const d = new Date(val.length === 7 ? `${val}-01` : val);
  return isNaN(d.getTime()) ? val : d.toLocaleDateString('en-GB', { year: 'numeric', month: 'short', day: 'numeric' });
};

const euStatus = (d: DrugDetailData): string => {
  if (d.expectedDecision) return `Decision expected ~${fmt(d.expectedDecision)}`;
  const ended = registerEndOf(d, fmt);
  if (ended) return `Authorised ${fmt(d.emaApprovalDate)} · ${ended.short}`;
  if (d.emaApprovalDate && /^\d/.test(d.emaApprovalDate)) return `Authorised ${fmt(d.emaApprovalDate)}`;
  const outlook = euOutlookOf(d);
  if (outlook) return `${outlook.text}${outlook.date ? ` · ${fmt(outlook.date)}` : ''}`;
  if (d.emaApprovalDate === 'Not in EMA') return 'Not centrally authorised';
  return '—';
};

const usStatus = (d: DrugDetailData): string => describeUsApproval(d, fmt).text;

const flagLabels = (d: DrugDetailData): string => {
  const f = d.emaFlags;
  if (!f) return '—';
  const stage = flagStageOf(d);
  const on: string[] = [];
  if (f.atmp) on.push('ATMP');
  if (f.orphan) on.push('Orphan');
  if (f.prime) on.push('PRIME');
  if (f.acc) on.push('Accelerated');
  if (f.cond) on.push(`Conditional${flagSuffix('cond', stage)}`);
  if (f.exc) on.push(`Except. circ.${flagSuffix('exc', stage)}`);
  if (f.bio) on.push('Biosimilar');
  if (f.gen) on.push('Generic');
  return on.length ? on.join(', ') : '—';
};

const facetLabels = (d: DrugDetailData): string[] =>
  parseIndication(d.indication).map((x) => x.label);

// One attribute row: label on the left, a cell per drug. Render prop lets a row
// show chips (facets) instead of plain text.
const CompareRow: React.FC<{
  label: string;
  items: DrugDetailData[];
  template: string;
  render: (d: DrugDetailData) => React.ReactNode;
}> = ({ label, items, template, render }) => (
  <div
    className="gap-2 py-2.5 border-t border-slate-100"
    style={{ display: 'grid', gridTemplateColumns: template }}
  >
    <div className="text-[10px] uppercase tracking-wider text-slate-400 font-semibold pt-0.5">{label}</div>
    {items.map((d) => (
      <div key={drugKey(d)} className="text-[13px] text-slate-700 leading-snug min-w-0">
        {render(d)}
      </div>
    ))}
  </div>
);

const ComparePanel: React.FC<Props> = ({ items, onClose, onRemove, labelCount = 0, onCompareLabels }) => {
  // Dynamic N-column grid: a fixed label column + one min-8.5rem cell per drug.
  // The inner wrapper is given an explicit min-width so more than ~3 drugs
  // overflow and scroll horizontally as a single aligned unit.
  const template = `5.5rem repeat(${items.length}, minmax(8.5rem, 1fr))`;
  const minWidth = `${5.5 + items.length * 8.5}rem`;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);
  useScrollLock();

  return (
    <div role="dialog" aria-modal="true" aria-label="Drug comparison"
      className="fixed inset-0 z-[60] flex items-end justify-center bg-slate-900/40 backdrop-blur-sm sm:items-center p-0 sm:p-4"
      onClick={onClose}
    >
      <div
        className="bg-white rounded-t-3xl sm:rounded-3xl w-full sm:max-w-4xl max-h-[90vh] overflow-y-auto shadow-2xl relative animate-in slide-in-from-bottom-4 duration-300"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="sticky top-0 bg-white/90 backdrop-blur-xl px-5 pt-6 pb-3 border-b border-slate-100 z-10">
          <button
            onClick={onClose}
            className="absolute top-5 right-4 p-2 text-slate-400 hover:text-slate-600 bg-slate-50 rounded-full"
            aria-label="Close"
          >
            <X size={18} />
          </button>
          <div className="flex items-center space-x-3 pr-8">
            <div className="p-2.5 bg-emerald-50 rounded-xl text-emerald-600 shrink-0">
              <GitCompare size={22} />
            </div>
            <div>
              <h2 className="text-xl font-bold text-slate-900 leading-tight">Compare</h2>
              <p className="text-sm text-slate-500 mt-0.5">
                {items.length} drugs side by side{items.length > 3 ? ' — scroll horizontally →' : ''}
              </p>
            </div>
          </div>
        </div>

        <div className="px-5 py-4 pb-[calc(env(safe-area-inset-bottom)+1.5rem)]">
          {onCompareLabels && labelCount > 0 && (
            <button
              onClick={onCompareLabels}
              className="mb-3 w-full inline-flex items-center justify-center gap-1.5 px-3.5 py-2.5 rounded-xl text-sm font-semibold bg-sky-600 text-white active:bg-sky-700 transition-colors"
            >
              <FileText size={16} /> Compare labels ({labelCount})
            </button>
          )}
          <div className="overflow-x-auto -mx-1 px-1">
            <div style={{ minWidth }}>
              {/* Drug name header cells */}
              <div className="gap-2" style={{ display: 'grid', gridTemplateColumns: template }}>
                <div />
                {items.map((d) => (
                  <div key={drugKey(d)} className="bg-slate-50 border border-slate-200 rounded-xl p-2.5 relative">
                    <button
                      onClick={() => onRemove(drugKey(d))}
                      className="absolute top-1.5 right-1.5 p-1 text-slate-300 hover:text-red-500"
                      aria-label={`Remove ${d.brandName}`}
                    >
                      <X size={13} />
                    </button>
                    <div className="font-bold text-slate-900 text-sm leading-tight pr-4">{d.brandName}</div>
                    <div className="text-[11px] text-slate-500 font-medium truncate">{d.genericName}</div>
                  </div>
                ))}
              </div>

              <div className="mt-1">
                <CompareRow label="EU (EMA)" items={items} template={template} render={(d) => euStatus(d)} />
                <CompareRow label="US (FDA)" items={items} template={template} render={(d) => usStatus(d)} />
                <CompareRow label="Company" items={items} template={template} render={(d) => d.company || '—'} />
                <CompareRow label="Class" items={items} template={template} render={(d) => d.drugClass || '—'} />
                <CompareRow
                  label="Area"
                  items={items}
                  template={template}
                  render={(d) =>
                    d.therapeuticArea
                      ? d.therapeuticArea.split(';').map((a) => a.trim()).filter(Boolean).join(' · ')
                      : '—'
                  }
                />
                <CompareRow label="Flags" items={items} template={template} render={(d) => flagLabels(d)} />
                <CompareRow
                  label="At a glance (parsed — verify)"
                  items={items}
                  template={template}
                  render={(d) => {
                    const f = facetLabels(d);
                    return f.length ? (
                      <div className="flex flex-wrap gap-1">
                        {f.map((l) => (
                          <span
                            key={l}
                            className="inline-flex items-center px-1.5 py-0.5 rounded bg-violet-50 text-violet-700 border border-violet-200 text-[10px] font-semibold"
                          >
                            {l}
                          </span>
                        ))}
                      </div>
                    ) : (
                      '—'
                    );
                  }}
                />
                <CompareRow label="Indication" items={items} template={template} render={(d) => d.indication || '—'} />
              </div>
            </div>
          </div>

          <p className="text-[10px] text-slate-400 mt-4 leading-snug">
            For informational purposes only — not medical advice and not a basis for treatment
            decisions. “At a glance” facets are auto-parsed from the approved indication and may be
            incomplete or wrong — verify every entry against the SmPC / EPAR or FDA label. The EU and US dates are each
            product's FIRST authorisation in that jurisdiction, not the approval of any particular indication, biomarker,
            line of therapy or population: later indication extensions carry their own dates, and the two jurisdictions
            often approve different indications — use the label comparison for the indication-level view.
            EU authorisation does not imply national reimbursement or availability.
          </p>
        </div>
      </div>
    </div>
  );
};

export default ComparePanel;
