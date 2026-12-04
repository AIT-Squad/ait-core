import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const project = new URL('../fixtures/ordinary-project/', import.meta.url);
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');

test('unit-ordinary_fixture_text_attributes', () => {
  const attributes = readFileSync(new URL('.gitattributes', project), 'utf8');
  assert.equal(attributes, '* text eol=lf\n');
  const manifest = JSON.parse(readFileSync(new URL('seed.json', project), 'utf8'));
  for (const file of manifest.files) {
    const bytes = readFileSync(new URL(file, project));
    assert.equal(bytes.includes(13), false, file);
  }
  const docs = new URL('project-docs/', project);
  for (const [indexName, documentRoot] of [
    ['chunks-index.yaml', 'docs/'],
    ['chunks-index-v0.1.yaml', 'versions/v0.1/'],
  ]) {
    const index = JSON.parse(readFileSync(new URL('.meta/' + indexName, docs), 'utf8'));
    for (const document of index.documents) {
      const bytes = readFileSync(new URL(documentRoot + document.file, docs));
      assert.equal(hash(bytes), document.sha256, documentRoot + document.file);
      for (const chunk of index.chunks.filter(({ file }) => file === document.file)) {
        const content = bytes.subarray(chunk.range.startByte, chunk.range.endByte);
        assert.equal(hash(content), chunk.range.sha256, chunk.id);
      }
    }
  }
});
