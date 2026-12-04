import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const project = new URL('../fixtures/ordinary-project/project-docs/', import.meta.url);

test('unit-ordinary_fixture_baseline_tdd', () => {
  const file = 'tdd/[TDD]-greeting.md';
  const bytes = readFileSync(new URL('docs/' + file, project));
  const index = JSON.parse(readFileSync(new URL('.meta/chunks-index.yaml', project), 'utf8'));
  const root = index.chunks.find(({ id }) => id === '[TDD]-greeting');
  const unit = index.chunks.find(({ id }) => id === '[TDD]-greeting:TEST');
  assert.ok(root && unit);
  assert.equal(root.file, file);
  assert.equal(unit.file, file);
  assert.equal(root.range.startByte, 0);
  assert.equal(root.range.endByte, unit.range.startByte);
  assert.equal(unit.range.endByte, bytes.length);
  const body = bytes.subarray(root.range.startByte, root.range.endByte);
  assert.equal(createHash('sha256').update(body).digest('hex'), root.range.sha256);
  assert.ok(body.toString('utf8').startsWith('<!-- @id:[TDD]-greeting -->'));
  assert.ok(body.toString('utf8').includes('target_file: "src/main.mjs"'));
  assert.ok(body.toString('utf8').includes('Importing the module produces no output.'));
});
