import type { DrugDetailData, EmaData, EuRegisterEnd } from '../types';

/**
 * Medicines that EMA's table still calls authorised although the Commission has
 * ended the authorisation (28.12.2026: 21, e.g. Roctavian and Zegalogue). The
 * record stays in EMA's list; every view that would say "authorised" says this too.
 */
export interface RegisterEnd { short: string; text: string; date: string; url: string }

const nameKey = (n: string): string => n.replace(/\s*\(previously[^)]*\)+\s*$/i, '').trim().toLowerCase();

let byUrl = new Map<string, EuRegisterEnd>();
let byName = new Map<string, EuRegisterEnd>();

/** Called with every EU snapshot (services/emaService.ts). */
export const __setEuRegister = (d: Pick<EmaData, 'authorised'>): void => {
  byUrl = new Map();
  byName = new Map();
  const count = new Map<string, number>();
  for (const m of d.authorised || []) count.set(nameKey(m.n), (count.get(nameKey(m.n)) || 0) + 1);
  for (const m of d.authorised || []) {
    if (!m.rw) continue;
    if (m.url) byUrl.set(m.url, m.rw);
    if (count.get(nameKey(m.n)) === 1) byName.set(nameKey(m.n), m.rw);
  }
};

export const describeRegisterEnd = (rw: EuRegisterEnd, fmt: (iso: string) => string): RegisterEnd => {
  const st = rw.st.toLowerCase();
  return {
    short: `EU Register: ${st} ${fmt(rw.d)}`,
    text: `The EU Union Register lists this authorisation as ${st} (${rw.dec ? `Commission decision ${rw.dec} of` : 'entry of'} ${fmt(rw.d)}). EMA’s medicine table still shows it as authorised.`,
    date: rw.d,
    url: `https://ec.europa.eu/health/documents/community-register/html/h${rw.id}.htm`,
  };
};

/** For a detail sheet of any tab that shows an EU authorisation date. */
export const registerEndOf = (d: DrugDetailData, fmt: (iso: string) => string): RegisterEnd | undefined => {
  if (!d.emaApprovalDate || !/^\d/.test(d.emaApprovalDate)) return undefined;
  if (d.statusNote && !/^Conditional MA converted/.test(d.statusNote)) return undefined; // already told as ended
  const rw = d.emaUrl && byUrl.size && byUrl.has(d.emaUrl) ? byUrl.get(d.emaUrl) : byName.get(nameKey(d.brandName));
  return rw && describeRegisterEnd(rw, fmt);
};
