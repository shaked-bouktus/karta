// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { collect } from './npm-alerts.mjs';
import { addOverrides, advisories, applyAudit, auditRegressions, needsReview, plan, saferPatch } from './npm-security.mjs';

const name = '@scope/tool';
const pkg = { name, ecosystem: 'npm' };
const path = 'node_modules/' + name;
const nested = 'node_modules/parent/' + path;

function lock(root, child) {
  const packages = { '': { name: 'karta', version: '0.1.0' }, [path]: { version: root, license: 'MIT' } };
  if (child) packages[nested] = { version: child };
  return { lockfileVersion: 3, packages };
}

function alert(number, range, patch) {
  const v = { package: pkg, vulnerable_version_range: range, first_patched_version: patch && { identifier: patch } };
  return { number, state: 'open', dependency: { package: pkg, manifest_path: 'headlamp-plugin/package-lock.json' },
    security_vulnerability: v, security_advisory: { vulnerabilities: [v] } };
}

test('skip only fully covered alerts across all occurrences and advisory ranges', () => {
  const a = alert(1, '>= 1.0.0, < 1.0.2', '1.0.2');
  a.security_advisory.vulnerabilities.push({ package: pkg, vulnerable_version_range: '>= 2, < 2.0.2' });
  const original = lock('1.0.0', '2.0.0');
  const partial = plan({ alerts: [a], pulls: [lock('1.0.2', '2.0.1')] }, original);
  assert.deepEqual(partial.targets.map(t => t.id), [1]);
  const covered = plan({ alerts: [a], pulls: [lock('1.0.2', '2.0.2')] }, original);
  assert.equal(covered.targets.length, 0);
  assert.deepEqual(covered.covered.map(t => t.id), [1]);
});

test('ignore closed, unrelated, already resolved and unpatched alerts', () => {
  const a = alert(1, '< 2', '2.0.0');
  const alerts = [{ ...a, state: 'fixed' }, { ...a, state: 'auto_dismissed' },
    { ...a, dependency: { package: pkg, manifest_path: 'other/package-lock.json' } },
    alert(2, '< 1', '1.0.0'), alert(3, '< 2', null)];
  assert.deepEqual(plan({ alerts, pulls: [] }, lock('1.0.0')).targets, []);
});

test('reject invalid ranges, versions and npm argument injection', () => {
  assert.throws(() => advisories([alert(1, 'bad', '2.0.0')]), /range/);
  assert.throws(() => advisories([alert(1, '< 2', 'git:bad')]), /version/);
  const bad = alert(1, '< 2', '2.0.0');
  bad.dependency.package = { ...pkg, name: '--force' };
  assert.throws(() => advisories([bad]), /name/);
});

test('retain only the requested audit patch with identical dependency edges', () => {
  const alerts = advisories([alert(1, '< 1.2.0', '1.2.0')]);
  const original = lock('1.0.0', '2.0.0');
  const audited = lock('1.2.1', '2.1.0');
  assert.deepEqual(applyAudit(original, audited, alerts), lock('1.2.1', '2.0.0'));
  audited.packages[path].dependencies = { other: '^1' };
  assert.deepEqual(applyAudit(original, audited, alerts), original);
  assert.deepEqual(applyAudit(original, lock('2.0.0'), alerts), original);
});

test('use the highest required patch and preserve unrelated nested versions', () => {
  const alerts = advisories([alert(1, '>= 2, < 3.0.0', '3.0.0'), alert(2, '< 3.0.3', '3.0.3')]);
  const manifest = {};
  addOverrides(manifest, lock('2.1.1', '1.0.0'), alerts, alerts, new Map());
  assert.deepEqual(manifest.overrides, { [name + '@2']: '3.0.3' });
});

test('skip partial major fixes, direct dependencies and existing version rules', () => {
  const alerts = advisories([alert(1, '< 3.0.3', '3.0.3')]);
  const manifest = { overrides: {} };
  addOverrides(manifest, lock('2.1.1', '1.0.0'), alerts, alerts, new Map());
  assert.deepEqual(manifest.overrides, {});
  for (const original of [{ overrides: { [name]: '^2' } }, { dependencies: { [name]: '^2' } }]) {
    const copy = structuredClone(original);
    addOverrides(copy, lock('2.0.0'), alerts, alerts, new Map());
    assert.deepEqual(copy, original);
  }
});

test('only changed packages with missing or unapproved licenses require review', () => {
  const before = lock('1.0.0');
  assert.equal(needsReview(before, lock('1.0.1')), false);
  assert.equal(needsReview(before, lock('1.0.1', '1.2.1')), true);
  const next = lock('1.0.1');
  next.packages[path].license = 'UNLICENSED';
  assert.equal(needsReview(before, next), true);
});

test('missing or malformed package versions cannot suppress a fix', () => {
  const alerts = [alert(1, '< 2', '2.0.0')];
  const empty = lock('2.0.0');
  delete empty.packages[path];
  assert.equal(plan({ alerts, pulls: [empty, lock('bad')] }, lock('1.0.0')).targets.length, 1);
});

test('read only the merged lockfile of a same-repository PR at the current base', () => {
  const sha = 'f'.repeat(40);
  const a = alert(1, '< 2', '2.0.0');
  const data = lock('2.0.0');
  const env = { GITHUB_REPOSITORY: 'example/karta', GITHUB_SHA: 'main' };
  const repo = { full_name: env.GITHUB_REPOSITORY };
  const api = endpoint => {
    if (endpoint.startsWith('dependabot/')) return [a];
    if (endpoint.startsWith('pulls?')) return [
      { number: 1, head: { ref: 'fix', repo: { full_name: 'fork/karta' } } },
      { number: 2, head: { ref: 'upgrade', repo, sha: 'tip' } },
    ];
    if (endpoint.startsWith('pulls/2/files')) return [{ filename: a.dependency.manifest_path, status: 'modified' }];
    if (endpoint === 'pulls/2') return [{ state: 'open', mergeable: true, merge_commit_sha: 'merge' }];
    if (endpoint === 'git/commits/merge') return [{ sha: 'merge', parents: [{ sha: 'main' }, { sha: 'tip' }] }];
    if (endpoint === 'contents/headlamp-plugin?ref=merge') return [{ path: a.dependency.manifest_path, sha }];
    assert.equal(endpoint, 'git/blobs/' + sha);
    return [{ encoding: 'base64', sha, content: Buffer.from(JSON.stringify(data)).toString('base64') }];
  };
  assert.deepEqual(collect(api, env).pulls, [data]);
  assert.deepEqual(collect(api, { ...env, GITHUB_SHA: 'new' }).pulls, []);
});

test('identify a redundant automation PR even when all alerts closed', () => {
  const branch = 'dependabot/renovate-npm-security-123';
  const repo = { full_name: 'example/karta' };
  const input = collect(endpoint => endpoint.startsWith('dependabot/') ? [] : [{ head: { ref: branch, repo } }],
    { GITHUB_REPOSITORY: repo.full_name });
  assert.deepEqual(input, { branch, alerts: [], pulls: [], retire: true });
});

test('advance an exact scoped override to a patched version without changing its selector', () => {
  const alerts = advisories([alert(1, '>=11.0.6, <=11.0.9', '11.0.10')]);
  const key = name + '@9';
  const manifest = { overrides: { [key]: '11.0.8', other: '^1' } };
  const generated = new Map();
  addOverrides(manifest, lock('11.0.8', '3.1.5'), alerts, alerts, generated);
  assert.deepEqual(manifest.overrides, { [key]: '11.0.10', other: '^1' });
  assert.equal(generated.get(name).key, key);
  for (const overrides of [
    { [name]: '11.0.8' }, { [key]: '^11.0.8' }, { [key]: '11.0.7' },
    { [name + '@^9']: '11.0.8' }, { [key]: '11.0.8', [name + '@10']: '11.0.8' },
  ]) {
    const next = { overrides: structuredClone(overrides) };
    addOverrides(next, lock('11.0.8'), alerts, alerts, new Map());
    assert.deepEqual(next.overrides, overrides);
  }
  const major = advisories([alert(2, '<12', '12.0.0')]);
  addOverrides(manifest, lock('11.0.10'), major, major, new Map());
  assert.equal(manifest.overrides[key], '11.0.10');
});

test('audit checks changed and nested versions against advisories absent from the original alerts', () => {
  const range = '>=11.0.6 <=11.0.9';
  const report = { auditReportVersion: 2, vulnerabilities: {
    [name]: { via: [{ dependency: name, range }] }, parent: { via: [name] },
  } };
  const base = lock('9.0.9');
  assert.deepEqual(auditRegressions(report, base, lock('11.0.8')), new Map([[name, [range]]]));
  assert.equal(auditRegressions(report, lock('11.0.8'), lock('11.0.8')).size, 0);
  assert.equal(auditRegressions(report, lock('11.0.8'), lock('11.0.8', '11.0.8')).size, 1);
  assert.equal(auditRegressions(report, base, lock('11.0.10', '11.0.8')).size, 1);
  assert.equal(auditRegressions(report, base, lock('11.0.8', '11.0.10')).size, 1);
  assert.equal(auditRegressions(report, base, lock('11.0.10')).size, 0);
  assert.throws(() => auditRegressions({ error: 'unavailable' }, base, base));
  assert.throws(() => auditRegressions({ auditReportVersion: 2, vulnerabilities: [] }, base, base));
  assert.throws(() => auditRegressions(report, base, lock('bad')));
  report.vulnerabilities[name].via[0].range = 'invalid';
  assert.throws(() => auditRegressions(report, base, base));
});

test('a vulnerable first fix advances to the lowest safe published patch or fails closed', () => {
  const rules = advisories([alert(1, '<11.0.8', '11.0.8'), alert(2, '=11.0.10', '11.0.11')]);
  const ranges = ['>=11.0.6 <=11.0.9'];
  const versions = ['11.0.8', '11.0.9', '11.0.10', '11.0.11-rc.1', '11.1.0', '12.0.0'];
  assert.equal(saferPatch('11.0.8', versions, ranges, rules), null);
  assert.equal(saferPatch('11.0.8', [...versions, '11.0.12', '11.0.11'], ranges, rules), '11.0.11');
});
