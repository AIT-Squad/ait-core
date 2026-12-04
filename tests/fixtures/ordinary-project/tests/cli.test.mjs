import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

test('prints the greeting from the Node entrypoint', () => {
  const entry = fileURLToPath(new URL('../src/main.mjs', import.meta.url));
  const output = execFileSync(process.execPath, [entry, 'Ada'], { encoding: 'utf8' });
  assert.equal(output.trimEnd(), 'Hello, Ada!');
});
