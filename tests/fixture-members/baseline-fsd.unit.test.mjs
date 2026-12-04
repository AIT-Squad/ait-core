import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const project = new URL('../fixtures/ordinary-project/project-docs/', import.meta.url);

test('unit-ordinary_fixture_baseline_fsd', () => {
  const file = 'fsd/[FSD]-greeting.md';
  const bytes = readFileSync(new URL('docs/' + file, project));
  const index = JSON.parse(readFileSync(new URL('.meta/chunks-index.yaml', project), 'utf8'));
  const root = index.chunks.find(({ id }) => id === '[FSD]-greeting');
  const format = index.chunks.find(({ id }) => id === '[FSD]-greeting:format');
  assert.ok(root && format);
  assert.equal(root.file, file);
  assert.equal(format.file, file);
  assert.equal(root.range.startByte, 0);
  assert.equal(root.range.endByte, format.range.startByte);
  const rootText = bytes.subarray(root.range.startByte, root.range.endByte).toString('utf8');
  assert.ok(rootText.startsWith('<!-- @id:[FSD]-greeting -->'));
  const api = bytes.subarray(format.range.startByte, format.range.endByte);
  assert.equal(createHash('sha256').update(api).digest('hex'), format.range.sha256);
  assert.ok(api.toString('utf8').includes('formatGreeting(name?: string): string'));
  assert.ok(api.toString('utf8').includes('node src/main.mjs [name]'));
});
