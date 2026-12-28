// services/emaFlags.ts — an authorisation type is only "granted" after the Commission decision.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { flagStageOf, flagSuffix, flagTitle } from '../../services/emaFlags.ts';

test('CHMP opinion only: recommended, never "as granted"', () => {
  const stage = flagStageOf({ expectedDecision: '2027-02-15', emaApprovalDate: 'MA expected' });
  assert.equal(stage, 'recommended');
  assert.match(flagTitle('cond', stage), /^The CHMP recommends a conditional marketing authorisation\. Not granted yet/);
  assert.match(flagTitle('exc', stage), /recommends a marketing authorisation under exceptional circumstances/);
  assert.equal(flagSuffix('cond', stage), ' (recommended)');
  assert.match(flagTitle('orphan', stage), /still pending/);
  assert.equal(flagSuffix('acc', stage), '');   // a procedure, not a type of authorisation
});

test('unrecorded outcome, never authorised, authorised', () => {
  assert.match(flagTitle('cond', flagStageOf({ emaApprovalDate: 'CHMP opinion adopted' })), /not the outcome/);
  assert.match(flagTitle('cond', flagStageOf({ emaApprovalDate: 'Never authorised' })), /never authorised/);
  const granted = flagStageOf({ emaApprovalDate: '2022-08-23' });
  assert.match(flagTitle('cond', granted), /as granted/);
  assert.equal(flagSuffix('cond', granted), '');
});
