// Draaien: node --experimental-strip-types dashboard/src/utils/localization.check.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isLocalizationHealthy } from './localization.ts';

test('RUNNING en INITIALIZED zijn gezond', () => {
  assert.equal(isLocalizationHealthy('RUNNING'), true);
  assert.equal(isLocalizationHealthy('INITIALIZED'), true);
});

test('slechte of ontbrekende status is niet gezond', () => {
  for (const s of ['NOT_INITIALIZED', 'not initialized', 'INITIALIZING', 'LOST', 'FAILED', 'error', '', undefined, null]) {
    assert.equal(isLocalizationHealthy(s), false, String(s));
  }
});
