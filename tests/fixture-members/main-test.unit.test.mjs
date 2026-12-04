import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const project = new URL('../fixtures/ordinary-project/', import.meta.url);

test('unit-ordinary_fixture_main_test', () => {
  const file = new URL('tests/main.test.mjs', project);
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const output = execFileSync(process.execPath, [
    '--test', '--test-reporter=tap', fileURLToPath(file),
  ], { cwd: fileURLToPath(project), env, encoding: 'utf8' });
  assert.match(output, /^ok \d+ - formats default and named greetings$/m);
  assert.match(output, /^# tests 1$/m);
  assert.match(output, /^# pass 1$/m);
});
