import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const project = new URL('../fixtures/ordinary-project/', import.meta.url);

test('unit-ordinary_fixture_config', () => {
  assert.equal(basename(fileURLToPath(project)), 'ordinary-project');
  const configuration = readFileSync(new URL('project-docs/.meta/config.yaml', project), 'utf8');
  const match = /^acceptance_command: (.+)\r?$/m.exec(configuration);
  assert.ok(match, 'acceptance_command');
  const command = match[1];
  assert.equal(command, 'node --test tests/main.test.mjs tests/cli.test.mjs');
  for (const entry of command.split(' ').slice(2)) {
    assert.ok(statSync(new URL(entry, project)).isFile(), entry);
  }
});
