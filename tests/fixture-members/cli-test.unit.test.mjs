import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const project = new URL('../fixtures/ordinary-project/', import.meta.url);
const file = new URL('tests/cli.test.mjs', project);

test('unit-ordinary_fixture_cli_test', () => {
  const before = readFileSync(file);
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const output = execFileSync(process.execPath, [
    '--test', '--test-reporter=tap', fileURLToPath(file),
  ], { cwd: fileURLToPath(project), env, encoding: 'utf8' });
  assert.match(output, /^ok \d+ - prints the greeting from the Node entrypoint$/m);
  assert.match(output, /^# tests 1$/m);
  assert.match(output, /^# pass 1$/m);
  assert.deepEqual(readFileSync(file), before);
});
