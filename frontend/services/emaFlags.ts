import type { DrugDetailData, EmaFlags } from '../types';

/**
 * Wording of the EMA flags by regulatory stage. EMA's table carries the same
 * flags before and after the Commission decision, but "conditional" and
 * "exceptional circumstances" name a TYPE OF AUTHORISATION: with a CHMP opinion
 * only they are recommended, not granted (Beqalzi read "as granted" in December
 * 2026 while its decision was pending), and for a refused or withdrawn
 * application they were only applied for. Orphan and PRIME are designations and
 * accelerated assessment is a procedure — true at every stage.
 */
export type FlagStage = 'granted' | 'recommended' | 'opinion' | 'never';

/** Stage of a detail-sheet record (same shape for every tab). */
export const flagStageOf = (d: Pick<DrugDetailData, 'expectedDecision' | 'emaApprovalDate'>): FlagStage =>
  d.expectedDecision ? 'recommended'
    : d.emaApprovalDate === 'CHMP opinion adopted' ? 'opinion'
    : d.emaApprovalDate === 'Never authorised' ? 'never'
    : 'granted';

const MA_TYPE: Partial<Record<keyof EmaFlags, string>> = {
  cond: 'conditional marketing authorisation',
  exc: 'marketing authorisation under exceptional circumstances',
};

/** Word added to a label that names an authorisation type nobody has granted ('' otherwise). */
export const flagSuffix = (key: keyof EmaFlags, stage: FlagStage): string =>
  !MA_TYPE[key] || stage === 'granted' ? '' : stage === 'recommended' ? ' (recommended)' : stage === 'opinion' ? ' (proposed)' : ' (not granted)';

/** Tooltip of a flag, or undefined when the label says it all. */
export const flagTitle = (key: keyof EmaFlags, stage: FlagStage): string | undefined => {
  const type = MA_TYPE[key];
  if (type) {
    if (stage === 'recommended') return `The CHMP recommends a ${type}. Not granted yet — the European Commission decision is pending.`;
    if (stage === 'opinion') return `EMA’s record names a ${type}, but not the outcome of the CHMP opinion. Nothing has been granted.`;
    if (stage === 'never') return `EMA’s record names a ${type}, but this medicine was never authorised.`;
  }
  if (key === 'cond') return 'Conditional marketing authorisation as granted (EMA data). Conversion to a full authorisation is shown in the detail sheet where known.';
  if (key === 'atmp') return 'Advanced therapy medicinal product — assessed by the Committee for Advanced Therapies (CAT), whose draft opinion the CHMP adopts.';
  if (key === 'orphan' && (stage === 'recommended' || stage === 'opinion')) return 'Orphan designation. Whether it is kept is reviewed at the time of the marketing authorisation, which is still pending.';
  return undefined;
};
