import { loadLabelFile } from './labelFiles';

/**
 * Where a stored EU label text comes from, when that is not EMA's product information:
 * the annex of a European Commission decision (Aumseqa, Mozobil). Read from the label
 * file itself — the approval → label queue lists recent medicines only.
 */
export interface EuLabelOrigin {
  url?: string; source?: string; annexDate?: string; decision?: string;
  /** Date of EMA's own product information, when the pipeline could not use that PDF. */
  emaRefused?: string;
  /** 'scrambled' = this medicine's own text, unreadable; watermark / mismatch / … = another authorisation's document, not a newer edition. */
  emaRefusedWhy?: string;
}

let index: Record<string, { sha?: string }> = {};
let releaseId: string | undefined;
/** Called whenever the EU label index is loaded (liveData.ts). */
export const setEuLabelIndex = (drugs: Record<string, { sha?: string }>, release?: string): void => { index = drugs || {}; releaseId = release; };

const fmt = (iso: string): string => {
  const d = new Date(iso.slice(0, 10));
  return isNaN(d.getTime()) ? iso : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
};

export const isEuAnnex = (d?: EuLabelOrigin | null): boolean => /^European Commission/.test(d?.source || '');

/** "SmPC text from the annex of the European Commission decision … of 14 Mar 2024. EMA has a newer edition …" — or null. */
export const describeEuAnnex = (d?: EuLabelOrigin | null): { text: string; newer: boolean } | null => {
  if (!isEuAnnex(d)) return null;
  const { annexDate, decision, emaRefused, emaRefusedWhy } = d!;
  const newer = !!emaRefused && emaRefusedWhy === 'scrambled' && (!annexDate || emaRefused.slice(0, 10) > annexDate);
  return {
    text: `SmPC text from the annex of the European Commission decision${decision ? ` ${decision}` : ''}${annexDate ? ` of ${fmt(annexDate)}` : ''}, not from EMA’s product information.`
      + (newer ? ` EMA has a newer edition (${fmt(emaRefused!)}) that DrugRadar could not read — changes since then are missing here; check EMA’s page.` : ''),
    newer,
  };
};

export interface EuAnnexInfo { text: string; newer: boolean; url?: string }
/** The same for a detail sheet or fact sheet that shows SmPC wording. Null: EMA's own text, no label, or not loadable. */
export const euAnnexFor = async (d: { emaUrl?: string; indicationNote?: string }): Promise<EuAnnexInfo | null> => {
  const slug = (d.emaUrl || '').split('/EPAR/')[1]?.trim();
  if (!slug || !index[slug] || !/^Wording of SmPC/.test(d.indicationNote || '')) return null;
  const doc = await loadLabelFile<EuLabelOrigin>('smpc', slug, index[slug].sha, releaseId);
  const info = describeEuAnnex(doc);
  return info && { ...info, url: doc!.url };
};
