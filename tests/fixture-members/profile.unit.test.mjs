import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const profileFile = new URL('../fixtures/ordinary-project/project-docs/.meta/profile.json', import.meta.url);

test('unit-ordinary_fixture_profile', () => {
  const profile = JSON.parse(readFileSync(profileFile, 'utf8'));
  assert.equal(profile.schema, 'ait-project-profile/1');
  assert.equal(profile.profile, 'spec-evolution/1');
  assert.equal(profile.basedOnVersion, null);
});
