// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

// Run only on a clean runner after validating the artifact against the tested base.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isSecurityBranch, securityBranchPrefix } from './npm-alerts.mjs';

const title = 'build(deps): update Headlamp plugin npm dependencies';

function api(endpoint, input, method = 'POST') {
  const args = ['api', endpoint];
  if (input) args.push('--method', method, '--input', '-');
  return JSON.parse(execFileSync('gh', args, {
    input: JSON.stringify(input), encoding: 'utf8', maxBuffer: 8 * 1024 * 1024,
  }));
}

function blob(contents) {
  return createHash('sha1').update('blob ' + contents.length + '\0').update(contents).digest('hex');
}

function description(before, after, delta, draft) {
  assert(/^[+-]?\d+$/.test(delta), 'Missing production bundle size change');
  const updates = new Set();
  for (const [path, pkg] of Object.entries(after.packages)) {
    if (!path || before.packages[path]?.version === pkg.version) continue;
    const name = pkg.name || path.split('node_modules/').at(-1);
    assert(/^(@[\w.-]+\/)?[\w.-]+$/.test(name) && /^[\w.+-]+$/.test(pkg.version));
    const license = /^[a-zA-Z0-9.+-]+$/.test(pkg.license ?? '') ? pkg.license : 'review license';
    updates.add(name + '@' + pkg.version + ' (' + license + ')');
  }
  return ['## What does this PR do?', '', 'Update the Headlamp plugin dependencies.', '',
    ...[...updates].sort().map(pkg => '- `' + pkg + '`'), '',
    ...(draft ? ['Review the version overrides and package licenses before merging.', ''] : []),
    'Fork validation for the Headlamp security workflow. Keep this PR in draft.', '',
    'Related to https://github.com/dsx-ai-factory/workload-map/issues/882', '',
    'The production bundle size changed by ' + delta + ' bytes.',
    'The plugin passed lint, type checks, tests and a production build.',
  ].join('\n');
}

export function publish(dir, env = process.env, request = api, input = {}) {
  // GitHub can retain the previous branch after a merge.
  const branch = input.branch ?? securityBranchPrefix + env.GITHUB_RUN_ID;
  assert(isSecurityBranch(branch), 'Unexpected branch');
  const { GITHUB_REPOSITORY: repo, GITHUB_SHA: base, APP_SLUG: slug } = env;
  const result = JSON.parse(readFileSync(join(dir, 'result.json')));
  assert(slug && repo && /^[a-f0-9]{40}$/.test(base) && result.base === base, 'Unexpected base');
  assert.equal(typeof result.draft, 'boolean');
  const retire = input.retire && result.fixed.length === 0;
  const bot = slug + '[bot]';
  const rest = (path, ...args) => request('repos/' + repo + '/' + path, ...args);
  const graphql = (query, input) => request('graphql', { query, variables: { input } }).data;
  const checkMain = () => assert.equal(rest('git/ref/heads/main').object.sha, base, 'Main moved');
  const files = ['package.json', 'package-lock.json'].map(name => ({
    path: 'headlamp-plugin/' + name, contents: retire ? null : readFileSync(join(dir, name)),
    original: readFileSync(join('headlamp-plugin', name)),
  }));
  const body = retire ? null : description(JSON.parse(files[1].original), JSON.parse(files[1].contents), env.BUNDLE_DELTA, result.draft);
  const ref = 'refs/heads/' + branch;
  const branches = rest('git/matching-refs/heads/' + branch);
  const head = branches.find(item => item.ref === ref)?.object.sha;
  const pulls = rest('pulls?head=' + repo.split('/')[0] + ':' + branch + '&state=open');
  assert(pulls.length <= 1);
  const [pr] = pulls;
  if (input.branch) assert(pr && head && head !== base, 'Existing PR moved or closed');
  if (pr) {
    assert(pr.user.login === bot && pr.base.ref === 'main' && pr.head.sha === head &&
      pr.head.repo.full_name === repo, 'Unexpected PR owner, target or head');
  }

  // Check every commit, not just the tip. Never reset or force-push a branch.
  const current = new Map(files.map(f => [f.path, blob(f.original)]));
  if (head && head !== base) {
    const diff = rest('compare/' + base + '...' + head);
    assert(diff.total_commits === diff.commits.length && diff.total_commits > 0 &&
      diff.commits.every(c => c.author?.login === bot && c.commit.verification.verified &&
        c.commit.message.startsWith(title + '\n')), 'Cannot update a branch with outside changes');
    if (pr && pr.body !== body) {
      const previous = diff.commits.at(-1).commit.message.split('\n\nSigned-off-by:')[0];
      assert.equal(previous, title + '\n\n' + pr.body?.replaceAll('\r\n', '\n'), 'PR description edited outside automation');
    }
    if (!retire && diff.merge_base_commit.sha !== base) {
      for (const f of files) {
        const old = rest('contents/' + f.path + '?ref=' + diff.merge_base_commit.sha);
        assert.equal(old.sha, current.get(f.path), 'Dependency files changed on main');
      }
    }
    for (const file of diff.files) {
      assert(current.has(file.filename) && file.status === 'modified', 'Unexpected branch files');
      current.set(file.filename, file.sha);
    }
  }
  if (retire) {
    assert(input.branch && pr && pr.title === title, 'Unexpected PR');
    checkMain();
    assert.equal(rest('git/ref/heads/' + branch).object.sha, head, 'Branch moved');
    rest('pulls/' + pr.number, { state: 'closed' }, 'PATCH');
    return;
  }
  const additions = files.filter(f => blob(f.contents) !== current.get(f.path))
    .map(f => ({ path: f.path, contents: f.contents.toString('base64') }));
  if (!additions.length && (!head || pr)) return;
  let published = head;
  checkMain();
  if (!head) rest('git/refs', { ref, sha: base });
  if (pr && !pr.draft && result.draft) {
    graphql('mutation($input: ConvertPullRequestToDraftInput!) { convertPullRequestToDraft(input: $input) { clientMutationId } }',
      { pullRequestId: pr.node_id });
  }
  if (additions.length) {
    const author = bot + ' <' + request('users/' + bot).id + '+' + bot + '@users.noreply.github.com>';
    const data = graphql('mutation($input: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $input) { commit { oid signature { isValid } } } }', {
      branch: { repositoryNameWithOwner: repo, branchName: branch }, expectedHeadOid: head || base,
      message: { headline: title, body: body + '\n\nSigned-off-by: ' + author },
      fileChanges: { additions },
    });
    const { commit } = data.createCommitOnBranch;
    assert(commit.signature?.isValid, 'Commit signature not verified');
    published = commit.oid;
  }
  checkMain();
  assert.equal(rest('git/ref/heads/' + branch).object.sha, published, 'Branch moved');
  if (!pr) rest('pulls', { title, body, head: branch, base: 'main', draft: true });
  else if (pr.body !== body) rest('pulls/' + pr.number, { body }, 'PATCH');
}

if (import.meta.main) publish(process.argv[2], process.env, api, JSON.parse(readFileSync(process.argv[3])));
