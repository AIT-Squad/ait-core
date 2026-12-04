import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const project = new URL('../fixtures/ordinary-project/project-docs/', import.meta.url);

test('unit-ordinary_fixture_baseline_prd', () => {
  const file = 'prd/[PRD]-greeting.md';
  const bytes = readFileSync(new URL('docs/' + file, project));
  const index = JSON.parse(readFileSync(new URL('.meta/chunks-index.yaml', project), 'utf8'));
  const root = index.chunks.find(({ id }) => id === '[PRD]-greeting');
  assert.ok(root);
  assert.equal(root.file, file);
  assert.equal(root.range.startByte, 0);
  assert.equal(root.range.endByte, bytes.length);
  const content = bytes.subarray(root.range.startByte, root.range.endByte);
  assert.equal(createHash('sha256').update(content).digest('hex'), root.range.sha256);
  const text = content.toString('utf8');
  assert.ok(text.startsWith('<!-- @id:[PRD]-greeting -->'));
  assert.ok(text.includes('The user may supply a name.'));
  assert.ok(text.includes('With no name, the greeting addresses the world.'));
});
