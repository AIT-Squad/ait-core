import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const project = new URL('../fixtures/ordinary-project/project-docs/', import.meta.url);

test('unit-ordinary_fixture_version_prd', () => {
  const index = JSON.parse(readFileSync(new URL('.meta/chunks-index-v0.1.yaml', project), 'utf8'));
  const requirement = index.chunks.find(({ id }) => id === '[PRD]-greeting');
  assert.ok(requirement);
  assert.equal(requirement.file, 'prd/[PRD]-greeting.md');
  const bytes = readFileSync(new URL('versions/v0.1/' + requirement.file, project));
  assert.equal(requirement.range.startByte, 0);
  assert.equal(requirement.range.endByte, bytes.length);
  const text = bytes.subarray(requirement.range.startByte, requirement.range.endByte).toString('utf8');
  assert.ok(text.includes('A user can run the program with Node to print a greeting.'));
  assert.ok(text.includes('The user may supply a name.'));
  assert.ok(text.includes('With no name, the greeting addresses the world.'));
});
