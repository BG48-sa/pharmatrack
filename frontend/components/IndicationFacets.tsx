import React, { useState } from 'react';
import { parseIndicationGroups, Facet, FacetGroup } from '../services/indicationParser';
import { Dna, Layers, Target, Combine, Users, AlertTriangle } from 'lucide-react';

// Visual style + display order per facet group. Biomarker leads — it's usually
// the field that decides whether a given patient is even eligible.
const GROUP: Record<FacetGroup, { order: number; cls: string; icon: React.ReactNode }> = {
  Biomarker: { order: 0, cls: 'bg-violet-50 text-violet-700 border-violet-200', icon: <Dna size={11} /> },
  Line: { order: 1, cls: 'bg-amber-50 text-amber-800 border-amber-200', icon: <Layers size={11} /> },
  Setting: { order: 2, cls: 'bg-blue-50 text-blue-700 border-blue-200', icon: <Target size={11} /> },
  Regimen: { order: 3, cls: 'bg-emerald-50 text-emerald-700 border-emerald-200', icon: <Combine size={11} /> },
  Population: { order: 4, cls: 'bg-slate-100 text-slate-600 border-slate-200', icon: <Users size={11} /> },
};

const Pills: React.FC<{ facets: Facet[] }> = ({ facets }) => {
  const sorted = [...facets].sort((a, b) => GROUP[a.group].order - GROUP[b.group].order);
  return (
    <div className="flex flex-wrap gap-1.5">
      {sorted.map((f) => (
        <span key={`${f.group}-${f.label}`} className={`inline-flex items-center gap-1 px-2 py-1 rounded-md border text-[11px] font-semibold ${GROUP[f.group].cls}`}>
          {GROUP[f.group].icon}
          {f.label}
        </span>
      ))}
    </div>
  );
};

// One facet group per indication passage, so the population, setting,
// biomarker and regimen of one indication are never mixed with those of
// another. A passage the parser cannot separate with confidence shows a
// notice instead of badges — the full text below is the reference.
// Labels that bundle several presentations can run to dozens of passages —
// show the first few and let the reader expand the rest.
const SHOW_FIRST = 6;

/** `notApproved`: the text is a proposed or refused indication, not label text. `summary`: DrugRadar's summary, no label yet. */
const IndicationFacets: React.FC<{ indication?: string; notApproved?: boolean; summary?: boolean }> = ({ indication, notApproved, summary }) => {
  const [expanded, setExpanded] = useState(false);
  const groups = parseIndicationGroups(indication);
  if (groups.length === 0) return null;
  const multi = groups.length > 1;
  // Which strength a passage applies to matters only when it is not all of them.
  const presentations = new Set(groups.flatMap((g) => g.presentations || []));
  const shown = expanded || groups.length <= SHOW_FIRST + 2 ? groups : groups.slice(0, SHOW_FIRST);

  return (
    <div className="mb-4 bg-slate-50 rounded-2xl p-3.5 border border-slate-100">
      <p className="text-[10px] uppercase tracking-wider text-slate-400 font-semibold mb-1.5">
        At a glance{multi ? ` — ${groups.length} indication passages` : ''}
      </p>
      {/* Visible, not microcopy: every badge is machine-read from the label text. */}
      <p className="inline-flex items-center gap-1 mb-2.5 px-2 py-1 rounded-md border border-amber-200 bg-amber-50 text-[11px] font-semibold text-amber-800 leading-snug">
        <AlertTriangle size={12} className="shrink-0" aria-hidden="true" />
        {notApproved ? 'Parsed from the proposed indication — not approved label text' : summary ? 'Parsed from DrugRadar’s summary — not label text' : 'Parsed from the label text — verify against the SmPC / FDA label'}
      </p>
      <div className="space-y-2.5">
        {shown.map((g, i) => (
          <div key={i}>
            {multi && (
              <p className="text-[11px] text-slate-500 leading-snug mb-1">
                <span className="font-semibold text-slate-600">{i + 1}.</span>{' '}
                {g.clause.length > 110 ? g.clause.slice(0, 107).replace(/\s+\S*$/, '') + '…' : g.clause}
              </p>
            )}
            {multi && !!g.presentations?.length && g.presentations.length < presentations.size && (
              <p className="text-[10px] text-slate-400 leading-snug mb-1">Listed under {g.presentations.join(' · ')}</p>
            )}
            {g.uncertain ? (
              <p className="inline-flex items-start gap-1.5 text-[11px] leading-snug text-amber-800 bg-amber-50 border border-amber-200 rounded-md px-2 py-1">
                <AlertTriangle size={12} className="shrink-0 mt-0.5" aria-hidden="true" />
                <span>No keywords shown: {g.uncertain}, so one set of badges could mix different indications. Read the full indication text below.</span>
              </p>
            ) : (
              <Pills facets={g.facets} />
            )}
          </div>
        ))}
        {shown.length < groups.length && (
          <button
            type="button"
            onClick={() => setExpanded(true)}
            className="text-[11px] font-semibold text-sky-600 active:text-sky-800"
          >
            Show all {groups.length} passages
          </button>
        )}
      </div>
      <p className="text-[10px] text-slate-400 mt-2 leading-snug">
        Keywords found in the {notApproved ? 'proposed indication text' : summary ? 'summarised indication' : 'approved indication text'}, grouped by passage — a reading aid, not a summary.
        Negations and thresholds are kept as written; a passage that may hold more than one indication shows
        no badges. Anything not listed here may still restrict eligibility — read the full indication below.
      </p>
    </div>
  );
};

export default IndicationFacets;
