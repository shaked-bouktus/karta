// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

// Renovate cannot match every nested package in the Headlamp lockfile.
// Resolve alerts in a scratch directory, keeping the checkout untouched.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

// Use npm's own range parser, including its prerelease semantics.
const npm = realpathSync(execFileSync('which', ['npm'], { encoding: 'utf8' }).trim());
const semver = createRequire(npm)('semver');
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const save = (path, data) => writeFileSync(path, JSON.stringify(data, null, 2) + '\n');
const unique = values => [...new Set(values)];

export function advisories(alerts) {
  return alerts.filter(a => a.state === 'open' && a.dependency.package.ecosystem === 'npm'
    && a.dependency.manifest_path === 'headlamp-plugin/package-lock.json').map(a => {
    const name = a.dependency.package.name;
    assert(/^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i.test(name), 'Invalid npm name');
    const vulnerability = a.security_vulnerability;
    const ranges = [vulnerability, ...a.security_advisory.vulnerabilities]
      .filter(v => v.package.name === name && v.package.ecosystem === 'npm')
      .map(v => v.vulnerable_version_range.replaceAll(',', ' '));
    assert(ranges.length && ranges.every(r => r && semver.validRange(r)), 'Invalid affected range');
    const patch = vulnerability.first_patched_version?.identifier;
    if (patch) assert(semver.valid(patch), 'Invalid patched version');
    return { id: a.number, name, patch, affected: version => ranges.some(r => semver.satisfies(version, r)) };
  });
}

function copies(lock, name) {
  assert(lock.lockfileVersion === 3 && lock.packages[''], 'Expected npm lockfile v3');
  return Object.entries(lock.packages).filter(([path, p]) =>
    path && (p.name ?? path.split('node_modules/').at(-1)) === name);
}

function remaining(lock, alert) {
  return copies(lock, alert.name).some(([, p]) => alert.affected(p.version));
}

export function plan({ alerts, pulls }, lock) {
  const all = advisories(alerts);
  const open = all.filter(a => remaining(lock, a));
  const covered = open.filter(a => pulls.some(head => {
    // Missing packages and incomplete PR lockfiles do not prove an upgrade.
    const entries = copies(head, a.name);
    return entries.length && entries.every(([, p]) => semver.valid(p.version) && !a.affected(p.version));
  }));
  const targets = open.filter(a => a.patch && !covered.includes(a));
  return { all, covered, targets };
}

function resolve(dir, manifest, lock, command) {
  save(join(dir, 'package.json'), manifest);
  save(join(dir, 'package-lock.json'), lock);
  const audit = command[0] === 'audit';
  let stdout;
  try {
    stdout = execFileSync(npm, [...command, '--package-lock-only', '--ignore-scripts', '--no-fund',
      ...(audit ? ['--json'] : ['--no-audit'])], {
      cwd: dir, timeout: 120000, maxBuffer: 16 * 1024 * 1024,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, CI: 'true' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    // npm reports residual vulnerabilities with exit 1 even after a partial fix.
    if (!audit || err.status !== 1) throw err;
    stdout = err.stdout;
    if (command.length > 1 && !JSON.parse(stdout).audit?.vulnerabilities) throw err;
  }
  assert.deepEqual(read(join(dir, 'package.json')), manifest);
  if (audit && command.length === 1) return JSON.parse(stdout);
  return read(join(dir, 'package-lock.json'));
}

// Take only compatible target entries from an audit fix. A new dependency
// graph requires a normal npm resolution and cannot be spliced into the lock.
export function applyAudit(lock, audited, pending) {
  const result = structuredClone(lock);
  for (const { name, affected } of pending) {
    for (const [path, old] of copies(lock, name)) {
      const next = audited.packages[path];
      if (!affected(old.version) || !next || next.name !== old.name || !semver.gt(next.version, old.version)
        || semver.major(next.version) !== semver.major(old.version)) continue;
      const edges = ['dependencies', 'optionalDependencies', 'peerDependencies', 'peerDependenciesMeta'];
      if (edges.every(k => isDeepStrictEqual(old[k], next[k]))) result.packages[path] = next;
    }
  }
  return result;
}

// Limit overrides to affected major lines. Preserve existing selectors,
// direct dependencies and older nested copies with their own constraints.
export function addOverrides(manifest, lock, pending, all, generated) {
  for (const name of unique(pending.map(a => a.name))) {
    if (['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']
      .some(k => Object.hasOwn(manifest[k] ?? {}, name))) continue;
    const overrides = manifest.overrides ??= {};
    const previous = generated.get(name);
    if (previous?.pinned) continue;
    const existing = Object.keys(overrides).filter(k => k === name || k.startsWith(name + '@'));
    const installed = copies(lock, name);
    const root = lock.packages['node_modules/' + name];
    if (!root || !pending.some(a => a.name === name && a.affected(root.version))) continue;
    const major = semver.major(root.version);
    // A partial upgrade cannot close an alert that still covers a nested major.
    if (!pending.some(a => a.name === name && installed.every(([, p]) =>
      !a.affected(p.version) || semver.major(p.version) === major))) continue;
    const rules = all.filter(a => a.name === name);
    if (installed.some(([, p]) => semver.major(p.version) === major && !rules.some(a => a.affected(p.version)))) continue;
    const patch = rules.filter(a => a.patch && a.affected(root.version)).map(a => a.patch)
      .sort(semver.rcompare).find(v => semver.gt(v, root.version) && !rules.some(a => a.affected(v)));
    if (!patch || (previous && (previous.patch !== patch || previous.majors.includes(major)))) continue;
    // An earlier repair can pin a version outside the original selector.
    // Preserve that selector and only advance an exact pin within its patch line.
    if (existing.length && !previous) {
      const [key] = existing;
      if (existing.length !== 1 || !/^\d+( \|\| \d+)*$/.test(key.slice(name.length + 1))
        || overrides[key] !== root.version || semver.diff(root.version, patch) !== 'patch') continue;
      overrides[key] = patch;
      generated.set(name, { key, patch, pinned: true });
      continue;
    }
    const majors = [...(previous?.majors ?? []), major];
    const key = name + '@' + majors.join(' || ');
    if (previous) delete overrides[previous.key];
    overrides[key] = patch;
    generated.set(name, { key, patch, majors });
  }
}

// A version absent from the original lockfile can have a different advisory.
// Apply the same npm advisory ranges to both trees, including nested copies.
export function auditRegressions(report, original, lock) {
  assert(report.auditReportVersion === 2 && !report.error && report.vulnerabilities
    && typeof report.vulnerabilities === 'object' && !Array.isArray(report.vulnerabilities), 'Invalid npm audit');
  const regressions = new Map();
  for (const { via } of Object.values(report.vulnerabilities)) {
    assert(Array.isArray(via) && via.length, 'Invalid npm advisory list');
    for (const advisory of via) {
      // A string points to another package with its own advisory in this report.
      if (typeof advisory === 'string') {
        assert(Object.hasOwn(report.vulnerabilities, advisory), 'Missing npm advisory');
        continue;
      }
      const { dependency: name, range } = advisory;
      assert(typeof name === 'string' && name && range && semver.validRange(range), 'Invalid npm advisory');
      const before = copies(original, name).map(([, p]) => p.version);
      for (const [, { version }] of copies(lock, name)) {
        assert(semver.valid(version), 'Invalid audited version');
        if (!semver.satisfies(version, range, { includePrerelease: true })) continue;
        const index = before.indexOf(version);
        if (index === -1) {
          regressions.set(name, [...(regressions.get(name) ?? []), range]);
          break;
        }
        before.splice(index, 1);
      }
    }
  }
  return regressions;
}

export function saferPatch(current, versions, ranges, alerts) {
  return semver.minSatisfying(versions.filter(v => semver.valid(v) && !semver.prerelease(v)
    && !ranges.some(r => semver.satisfies(v, r)) && !alerts.some(a => a.affected(v))), '>' + current + ' ~' + current);
}

export function needsReview(original, lock) {
  const licenses = new Set(['MIT', 'ISC', 'BSD-2-Clause', 'BSD-3-Clause', 'Apache-2.0']);
  return Object.entries(lock.packages).some(([path, p]) => {
    const old = original.packages[path];
    return path && (p.version !== old?.version || p.license !== old?.license) && !licenses.has(p.license);
  });
}

export function repair(dir, manifest, original, input) {
  const { all, targets, covered } = plan(input, original);
  let lock = original;
  const names = unique(targets.map(a => a.name));
  const unresolved = () => targets.filter(a => remaining(lock, a));
  for (const name of names) {
    const pending = unresolved().filter(a => a.name === name);
    if (!pending.length) continue;
    const updated = resolve(dir, manifest, lock, ['update', name]);
    if (pending.some(a => !remaining(updated, a))) lock = updated;
  }
  if (unresolved().length) {
    // Start from the original tree so earlier updates cannot mask a compatible patch.
    const audit = resolve(dir, manifest, original, ['audit', 'fix']);
    lock = applyAudit(lock, audit, unresolved());
  }
  let candidate = structuredClone(manifest);
  const beforeOverrides = lock;
  const generated = new Map();
  // A major override can introduce another vulnerable major of a related package.
  for (let pass = 0; pass < 2 && unresolved().length; pass++) {
    const next = structuredClone(candidate);
    addOverrides(next, lock, unresolved(), all, generated);
    if (!generated.size || isDeepStrictEqual(next, candidate)) break;
    candidate = next;
    lock = resolve(dir, candidate, lock, ['update', ...generated.keys()]);
  }
  if (targets.some(a => !remaining(lock, a))) {
    const regressions = () => auditRegressions(resolve(dir, candidate, lock, ['audit']), original, lock);
    const unsafe = regressions();
    for (const [name, ranges] of unsafe) {
      const pin = generated.get(name);
      assert(pin, 'A dependency update introduced a vulnerability in ' + name);
      const versions = JSON.parse(execFileSync(npm, ['view', name, 'versions', '--json', '--ignore-scripts'], {
        cwd: dir, timeout: 120000, env: { PATH: process.env.PATH, HOME: process.env.HOME, CI: 'true' },
      }));
      const patch = saferPatch(pin.patch, versions, ranges, all.filter(a => a.name === name));
      assert(patch, 'No safe patch for ' + name);
      candidate.overrides[pin.key] = patch;
    }
    if (unsafe.size) {
      // Rebuild all overrides together. Updating the new pin alone can leave
      // the rejected version at the root and install a patched nested copy.
      lock = resolve(dir, candidate, beforeOverrides, ['update', ...generated.keys()]);
      assert.equal(regressions().size, 0, 'A dependency update introduced a vulnerability');
    }
  }
  for (const a of all) {
    const before = copies(original, a.name).filter(([, p]) => a.affected(p.version));
    const after = copies(lock, a.name).filter(([, p]) => a.affected(p.version));
    assert(after.length <= before.length && after.every(([, p]) => before.some(([, q]) => p.version === q.version)),
      'A change introduced an affected version');
  }
  const fixed = targets.filter(a => !remaining(lock, a)).map(a => a.id);
  const result = { base: process.env.GITHUB_SHA, fixed, covered: covered.map(a => a.id), draft: generated.size > 0 || needsReview(original, lock) };
  return { result, manifest: candidate, lock };
}

if (import.meta.main) {
  const [input, out] = process.argv.slice(2);
  const dir = mkdtempSync(join(tmpdir(), 'npm-security-'));
  try {
    const { result, manifest, lock } = repair(dir, read('headlamp-plugin/package.json'),
      read('headlamp-plugin/package-lock.json'), read(input));
    mkdirSync(out, { recursive: true });
    save(join(out, 'result.json'), result);
    if (result.fixed.length) {
      save(join(out, 'package.json'), manifest);
      save(join(out, 'package-lock.json'), lock);
    }
    console.log('Resolved %d alerts, %d covered by other PRs', result.fixed.length, result.covered.length);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
