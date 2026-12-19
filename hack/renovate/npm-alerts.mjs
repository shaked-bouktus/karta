// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { plan } from './npm-security.mjs';

const lockPath = 'headlamp-plugin/package-lock.json';

// The repository allows dependabot/**. Renovate prunes stale branches under renovate/**.
export const securityBranchPrefix = 'dependabot/renovate-npm-security-';

export function isSecurityBranch(ref) {
  return ref.startsWith(securityBranchPrefix) && /^\d+$/.test(ref.slice(securityBranchPrefix.length));
}

function pages(path) {
  return JSON.parse(execFileSync('gh', ['api', '--paginate', '--slurp',
    'repos/' + process.env.GITHUB_REPOSITORY + '/' + path], {
    encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
  })).flat();
}

function lockfile(api, sha) {
  assert(/^[a-f0-9]{40}$/.test(sha));
  const [blob] = api('git/blobs/' + sha);
  assert(blob.encoding === 'base64' && blob.sha === sha);
  try {
    const lock = JSON.parse(Buffer.from(blob.content, 'base64'));
    if (lock?.lockfileVersion === 3 && lock.packages?.['']?.name === 'karta' &&
      Object.values(lock.packages).every(p => p && typeof p.version === 'string')) return lock;
  } catch {
    // A malformed PR is not evidence of a fix.
  }
}

// Inspect only GitHub's merge result for this exact base and PR head.
// Never check out or execute a PR branch.
export function collect(api = pages, env = process.env) {
  const alerts = api('dependabot/alerts?state=open&ecosystem=npm&per_page=100')
    .filter(a => a.dependency.manifest_path === lockPath);
  const pulls = [];
  let branch, active;
  for (const pr of api('pulls?state=open&base=main&per_page=100')) {
    if (pr.head.repo?.full_name !== env.GITHUB_REPOSITORY) continue;
    const own = isSecurityBranch(pr.head.ref);
    if (own) {
      assert(!branch, 'Multiple open npm security PRs');
      branch = pr.head.ref;
    }
    if (!alerts.length) continue;
    const file = api('pulls/' + pr.number + '/files?per_page=100')
      .find(f => f.filename === lockPath && f.status === 'modified');
    if (!file) continue;
    if (own) {
      active = lockfile(api, file.sha);
      continue;
    }
    const [detail] = api('pulls/' + pr.number);
    if (!detail.mergeable || detail.state !== 'open' || !detail.merge_commit_sha) continue;
    const [merge] = api('git/commits/' + detail.merge_commit_sha);
    if (merge.parents[0]?.sha !== env.GITHUB_SHA || merge.parents[1]?.sha !== pr.head.sha) continue;
    const merged = api('contents/headlamp-plugin?ref=' + merge.sha).find(f => f.path === lockPath);
    if (!merged) continue;
    const lock = lockfile(api, merged.sha);
    if (lock) pulls.push(lock);
  }
  const input = { alerts, pulls, branch };
  if (branch) {
    const main = JSON.parse(readFileSync(lockPath));
    const { targets } = plan(input, main);
    // Leave unresolved work alone if the registry cannot reproduce a fix.
    const previous = active ? plan({ alerts, pulls: [active] }, main).covered : [];
    input.retire = !targets.length || (previous.length > 0 && previous.every(p => !targets.some(t => t.id === p.id)));
  }
  return input;
}

if (import.meta.main) {
  writeFileSync(process.argv[2], JSON.stringify(collect()), { mode: 0o600 });
}
