import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatGreeting } from '../src/main.mjs';

test('formats default and named greetings', () => {
  assert.equal(formatGreeting(), 'Hello, world!');
  assert.equal(formatGreeting('Ada'), 'Hello, Ada!');
});
