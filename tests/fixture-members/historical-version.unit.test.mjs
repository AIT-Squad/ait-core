import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const versionFile = new URL('../fixtures/ordinary-project/project-docs/.meta/versions/v0.1.yaml', import.meta.url);

test('unit-ordinary_fixture_historical_version', () => {
  const version = JSON.parse(readFileSync(versionFile, 'utf8'));
  assert.equal(version.version, 'v0.1');
  assert.equal(version.phase, 'merged');
  assert.equal(version.dependencies.based_on, null);
  assert.equal(version.revert_anchor.docs_ref, 'v0.1');
  assert.equal(version.revert_anchor.code_result, null);
  assert.equal(version.projection, 'indexed/1');
  assert.equal(version.lifecycle.protocol, 'spec-lifecycle/2');
  assert.equal(version.lifecycle.mutationRevision, 'b2fcc8e82485e5d3919d0187b8737bb8a2873405bfa4f1a7c94ec567092a6031');
  assert.equal(version.lifecycle.baseRevision, '583310b670ea787579c2d83b37f6444945ddf4cf87e66f9aa30b5ac635bb3f09');
  assert.deepEqual(version.lifecycle.committedBatchIds, []);
  assert.deepEqual(version.lifecycle.invalidatedBatchIds, []);
});
