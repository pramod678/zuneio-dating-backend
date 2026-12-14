import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareVersions, updateFor } from '../src/modules/appReleases/appVersion.js';

const v = (version, build = 0, mandatory = false) => ({ version, build, mandatory });

test('versions compare as numbers, then by build', () => {
  assert.ok(compareVersions(v('1.10.0'), v('1.9.0')) > 0);
  assert.ok(compareVersions(v('1.0.0', 3), v('1.0.0', 2)) > 0);
  assert.ok(compareVersions(v('1.0.1', 1), v('1.0.0', 9)) > 0);
  assert.equal(compareVersions(v('1.2'), v('1.2.0')), 0);
});

test('up to date: no releases, the same one, or only older ones', () => {
  assert.equal(updateFor(v('1.0.0', 1), []).status, 'none');
  assert.equal(updateFor(v('1.1.0', 4), [v('1.1.0', 4, true), v('1.0.0', 1, true)]).status, 'none');
});

test('a release without a build number never asks members already on that version', () => {
  assert.equal(updateFor(v('1.1.0', 1), [v('1.1.0', 0, true)]).status, 'none');
});

test('a higher build of the same version is an update', () => {
  assert.equal(updateFor(v('1.0.0', 1), [v('1.0.0', 2)]).status, 'optional');
});

test('a mandatory release still applies once a newer optional one is out', () => {
  const live = [v('1.1.0', 0, true), v('1.2.0')];
  const old = updateFor(v('1.0.0', 1), live);
  assert.equal(old.status, 'required');
  assert.equal(old.latest.version, '1.2.0');
  assert.equal(updateFor(v('1.1.0', 1), live).status, 'optional');
});
