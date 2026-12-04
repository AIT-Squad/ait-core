import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatGreeting } from '../fixtures/ordinary-project/src/main.mjs';

test('unit-ordinary_fixture_program', () => {
  assert.equal(formatGreeting(), 'Hello, world!');
  assert.equal(formatGreeting('Ada'), 'Hello, Ada!');
});
