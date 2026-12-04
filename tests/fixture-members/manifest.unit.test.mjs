import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { test } from 'node:test';

const project = new URL('../fixtures/ordinary-project/', import.meta.url);

test('unit-ordinary_fixture_manifest', () => {
  const manifest = JSON.parse(readFileSync(new URL('package.json', project), 'utf8'));
  assert.equal(manifest.name, 'ordinary-greeting');
  assert.equal(manifest.version, '0.1.0');
  assert.equal(manifest.private, true);
  assert.equal(manifest.type, 'module');
  assert.equal(manifest.main, 'src/main.mjs');
  assert.equal(manifest.scripts.start, 'node src/main.mjs');
  assert.equal(manifest.scripts.test, 'node --test tests/main.test.mjs tests/cli.test.mjs');
  for (const entry of [manifest.main, ...manifest.scripts.test.split(' ').slice(2)]) {
    assert.ok(statSync(new URL(entry, project)).isFile(), entry);
  }
});
