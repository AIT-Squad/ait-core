import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const project = new URL('../fixtures/ordinary-project/project-docs/', import.meta.url);

test('unit-ordinary_fixture_version_tdd', () => {
  const index = JSON.parse(readFileSync(new URL('.meta/chunks-index-v0.1.yaml', project), 'utf8'));
  const file = 'tdd/[TDD]-greeting.md';
  const bytes = readFileSync(new URL('versions/v0.1/' + file, project));
  const root = index.chunks.find(({ id }) => id === '[TDD]-greeting');
  const unit = index.chunks.find(({ id }) => id === '[TDD]-greeting:TEST');
  assert.ok(root && unit);
  assert.equal(root.file, file);
  assert.equal(unit.file, file);
  assert.equal(root.range.endByte, unit.range.startByte);
  assert.equal(unit.range.endByte, bytes.length);
  const rootText = bytes.subarray(root.range.startByte, root.range.endByte).toString('utf8');
  const unitText = bytes.subarray(unit.range.startByte, unit.range.endByte).toString('utf8');
  assert.ok(rootText.includes('target_file: "src/main.mjs"'));
  assert.ok(unitText.startsWith('<!-- @id:[TDD]-greeting:TEST -->'));
  assert.ok(unitText.includes('target_file: "tests/main.test.mjs"'));
});
