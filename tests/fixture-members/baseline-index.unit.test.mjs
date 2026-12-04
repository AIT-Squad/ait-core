import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const project = new URL('../fixtures/ordinary-project/project-docs/', import.meta.url);
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');

test('unit-ordinary_fixture_baseline_index', () => {
  const index = JSON.parse(readFileSync(new URL('.meta/chunks-index.yaml', project), 'utf8'));
  assert.equal(index.schema, 'ait-spec-index/1');
  assert.equal(index.projection, 'indexed/1');
  assert.deepEqual(index.documents.map(({ file }) => file), [
    'fsd/[FSD]-greeting.md', 'prd/[PRD]-greeting.md', 'tdd/[TDD]-greeting.md',
  ]);
  assert.deepEqual(index.chunks.map(({ id }) => id).sort(), [
    '[FSD]-greeting', '[FSD]-greeting:TEST', '[FSD]-greeting:format',
    '[PRD]-greeting', '[TDD]-greeting', '[TDD]-greeting:TEST',
  ]);
  for (const document of index.documents) {
    const bytes = readFileSync(new URL('docs/' + document.file, project));
    assert.equal(hash(bytes), document.sha256, document.file);
    for (const chunk of index.chunks.filter(({ file }) => file === document.file)) {
      const { id, startByte, endByte, sha256 } = chunk.range;
      assert.equal(id, chunk.id);
      assert.ok(startByte >= 0 && endByte <= bytes.length && endByte > startByte, id);
      const section = bytes.subarray(startByte, endByte);
      assert.ok(section.toString('utf8').startsWith('<!-- @id:' + id + ' -->'), id);
      assert.equal(hash(section), sha256, id);
    }
  }
});
