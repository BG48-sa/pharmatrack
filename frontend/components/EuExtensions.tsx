import React, { useState } from 'react';
import { ExternalLink, Sparkles, Undo2 } from 'lucide-react';
import { EuExtension, Paragraph, changedParagraphs, describeExtension, extensionsFor, hasMarks } from '../services/euExtensions';

const STYLE: Record<string, { box: string; head: string; note: string }> = {
  pending: { box: 'bg-indigo-50 border-indigo-200', head: 'text-indigo-800', note: 'text-indigo-700' },
  unknown: { box: 'bg-amber-50 border-amber-200', head: 'text-amber-900', note: 'text-amber-800' },
  decided: { box: 'bg-emerald-50 border-emerald-200', head: 'text-emerald-900', note: 'text-emerald-800' },
  withdrawn: { box: 'bg-slate-50 border-slate-200', head: 'text-slate-700', note: 'text-slate-600' },
};

// EMA prints new words in bold and removed words struck through. Both marks
// change the meaning, so they are kept — as <ins>/<del> for screen readers too.
const Words: React.FC<{ p: Paragraph }> = ({ p }) => (
  <p className="text-[13px] leading-relaxed text-slate-800 mt-1.5">
    {p.map(([m, w], i) =>
      m === 'n' ? <ins key={i} className="font-bold no-underline">{w}</ins>
        : m === 'o' ? <del key={i} className="text-slate-500">{w}</del>
          : <React.Fragment key={i}>{w}</React.Fragment>)}
  </p>
);

const Card: React.FC<{ e: EuExtension }> = ({ e }) => {
  const [all, setAll] = useState(false);
  const { title, note } = describeExtension(e);
  const s = STYLE[e.state] || STYLE.unknown;
  const cut = e.text ? changedParagraphs(e.text) : null;
  return (
    <section className={`mb-4 border rounded-2xl p-4 ${s.box}`}>
      <h3 className={`text-[13px] font-bold leading-snug flex items-start gap-1.5 ${s.head}`}>
        {e.state === 'withdrawn' ? <Undo2 size={14} className="shrink-0 mt-0.5" aria-hidden="true" /> : <Sparkles size={14} className="shrink-0 mt-0.5" aria-hidden="true" />}
        <span>{title}</span>
      </h3>
      {e.text && (all || !cut!.more ? e.text : cut!.shown).map((p, i) => <Words key={i} p={p} />)}
      {cut?.more && (
        <button onClick={() => setAll(!all)} className={`mt-1.5 py-1 text-[12px] font-semibold underline ${s.note}`}>
          {all ? 'Show only the changed part' : 'Show the full wording'}
        </button>
      )}
      <p className={`text-[11px] mt-2 leading-snug ${s.note}`}>
        {note}
        {e.text && hasMarks(e.text) && <> Bold = new, struck through = removed.</>}
        {!e.text && <> Exact wording:</>}{' '}
        <a href={e.url} target="_blank" rel="noopener noreferrer" className="font-semibold underline whitespace-nowrap">
          EMA page <ExternalLink size={10} className="inline mb-0.5" aria-hidden="true" />
        </a>
      </p>
    </section>
  );
};

/** New or changed EU uses the label does not carry yet (nothing for most medicines). */
const EuExtensions: React.FC<{ emaUrl?: string }> = ({ emaUrl }) => (
  <>{extensionsFor(emaUrl).map((e) => <Card key={e.key} e={e} />)}</>
);

export default EuExtensions;
