import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const recordFile = new URL('../fixtures/ordinary-project/project-docs/.meta/spec-retiring/baseline.json', import.meta.url);

test('unit-ordinary_fixture_baseline_retiring', () => {
  const record = JSON.parse(readFileSync(recordFile, 'utf8'));
  assert.equal(record.schema, 'ait-retirement-decisions/1');
  assert.deepEqual(record.slices, []);
});
