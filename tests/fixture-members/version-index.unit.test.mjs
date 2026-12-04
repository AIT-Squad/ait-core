import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const project = new URL('../fixtures/ordinary-project/project-docs/', import.meta.url);
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');

test('unit-ordinary_fixture_version_index', () => {
  const index = JSON.parse(readFileSync(new URL('.meta/chunks-index-v0.1.yaml', project), 'utf8'));
  const version = JSON.parse(readFileSync(new URL('.meta/versions/v0.1.yaml', project), 'utf8'));
  assert.equal(version.version, 'v0.1');
  assert.equal(index.schema, 'ait-spec-index/1');
  assert.deepEqual(index.documents.map(({ file }) => file), [
    'fsd/[FSD]-greeting.md', 'prd/[PRD]-greeting.md', 'tdd/[TDD]-greeting.md',
  ]);
  for (const document of index.documents) {
    const bytes = readFileSync(new URL('versions/v0.1/' + document.file, project));
    assert.equal(hash(bytes), document.sha256, document.file);
    const chunks = index.chunks.filter(({ file }) => file === document.file)
      .sort((a, b) => a.range.startByte - b.range.startByte);
    assert.ok(chunks.length > 0, document.file);
    let end = 0;
    for (const chunk of chunks) {
      const { startByte, endByte, sha256, id } = chunk.range;
      assert.equal(id, chunk.id);
      assert.equal(startByte, end, chunk.id);
      assert.ok(endByte > startByte && endByte <= bytes.length, chunk.id);
      const section = bytes.subarray(startByte, endByte);
      assert.ok(section.toString('utf8').startsWith('<!-- @id:' + chunk.id + ' -->'));
      assert.equal(hash(section), sha256, chunk.id);
      end = endByte;
    }
    assert.equal(end, bytes.length, document.file);
  }
});
