import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const project = new URL('../fixtures/ordinary-project/project-docs/', import.meta.url);

test('unit-ordinary_fixture_version_graph', () => {
  const graph = JSON.parse(readFileSync(new URL('.meta/specgraph-v0.1.yaml', project), 'utf8'));
  assert.equal(graph.schema, 'ait-specgraph/2');
  const roots = graph.nodes.filter(({ role }) => role === 'root');
  assert.deepEqual(roots.map(({ id }) => id).sort(), [
    '[FSD]-greeting', '[PRD]-greeting', '[TDD]-greeting',
  ]);
  assert.deepEqual(graph.edges, [
    { src: '[PRD]-greeting', dst: '[FSD]-greeting', rel: 'derives' },
    { src: '[FSD]-greeting:format', dst: '[TDD]-greeting', rel: 'details' },
  ]);
  for (const file of new Set(graph.nodes.map(({ file }) => file))) {
    const text = readFileSync(new URL('versions/v0.1/' + file, project), 'utf8');
    for (const node of graph.nodes.filter((entry) => entry.file === file)) {
      assert.ok(text.includes('<!-- @id:' + node.id + ' -->'), node.id);
    }
  }
});
