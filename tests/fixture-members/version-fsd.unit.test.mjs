import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const project = new URL('../fixtures/ordinary-project/project-docs/', import.meta.url);

test('unit-ordinary_fixture_version_fsd', () => {
  const index = JSON.parse(readFileSync(new URL('.meta/chunks-index-v0.1.yaml', project), 'utf8'));
  const file = 'fsd/[FSD]-greeting.md';
  const source = readFileSync(new URL('versions/v0.1/' + file, project));
  const format = index.chunks.find(({ id }) => id === '[FSD]-greeting:format');
  const acceptance = index.chunks.find(({ id }) => id === '[FSD]-greeting:TEST');
  assert.ok(format && acceptance);
  assert.equal(format.file, file);
  assert.equal(acceptance.file, file);
  assert.equal(format.range.endByte, acceptance.range.startByte);
  const text = source.subarray(acceptance.range.startByte, acceptance.range.endByte).toString('utf8');
  assert.ok(text.startsWith('<!-- @id:[FSD]-greeting:TEST -->'));
  assert.ok(text.includes('target_file: "tests/cli.test.mjs"'));
  assert.ok(text.includes('Hello, Ada!'));
});
