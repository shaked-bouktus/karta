// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { publish } from './publish-npm-security.mjs';

const base = 'a'.repeat(40);
const repo = 'example/karta';
const branch = 'dependabot/renovate-npm-security-123';
const bot = { login: 'example[bot]' };
const env = { GITHUB_RUN_ID: '123', GITHUB_SHA: base, GITHUB_REPOSITORY: repo, APP_SLUG: 'example', BUNDLE_DELTA: '-123' };

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'publish-npm-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  copyFileSync('headlamp-plugin/package.json', join(dir, 'package.json'));
  const lock = JSON.stringify({ packages: { 'node_modules/lib': { version: '2.0.0' } } });
  writeFileSync(join(dir, 'package-lock.json'), lock);
  writeFileSync(join(dir, 'result.json'), JSON.stringify({ base, draft: true, fixed: [1] }));

  const state = { main: base, writes: [], branches: [], pulls: [], signed: true };
  const request = (endpoint, input, method) => {
    const path = endpoint.replace('repos/' + repo + '/', '');
    if (input) state.writes.push({ path, input, method });
    if (path === 'git/ref/heads/main') return { object: { sha: state.main } };
    if (path.startsWith('git/matching-refs/heads/')) return state.branches;
    if (path === 'git/ref/heads/' + branch) return state.branches[0];
    if (path.startsWith('pulls?')) return state.pulls;
    if (path === 'users/example[bot]') return { id: 42 };
    if (path === 'git/refs') state.branches.unshift({ ref: input.ref, object: { sha: input.sha } });
    else if (path === 'pulls') {
      state.pulls.push({ ...input, user: bot, number: 1, node_id: 'PR1', base: { ref: 'main' },
        head: { sha: state.branches[0].object.sha, repo: { full_name: repo } } });
    } else if (path === 'pulls/1') state.pulls[0].body = input.body;
    else if (path.startsWith('compare/')) return state.diff;
    else if (path === 'graphql') {
      if (input.query.includes('convertPullRequestToDraft')) {
        state.pulls[0].draft = true;
        return { data: {} };
      }
      const { message, expectedHeadOid } = input.variables.input;
      assert.deepEqual(input.variables.input.branch, { repositoryNameWithOwner: repo, branchName: branch });
      assert.equal(expectedHeadOid, state.branches[0].object.sha);
      state.branches[0].object.sha = 'b'.repeat(40);
      state.diff = {
        merge_base_commit: { sha: base }, total_commits: 1,
        commits: [{ author: bot, commit: { message: message.headline + '\n\n' + message.body,
          verification: { verified: state.signed } } }],
        files: [{ filename: 'headlamp-plugin/package-lock.json', status: 'modified',
          sha: createHash('sha1').update('blob ' + lock.length + '\0' + lock).digest('hex') }],
      };
      return { data: { createCommitOnBranch: { commit: { oid: state.branches[0].object.sha, signature: { isValid: state.signed } } } } };
    } else assert.fail('Unexpected endpoint ' + path);
  };
  state.run = () => publish(dir, env, request, state.input);
  state.retire = () => {
    writeFileSync(join(dir, 'result.json'), JSON.stringify({ base, draft: false, fixed: [] }));
    state.input = { branch, retire: true };
    state.run();
  };
  return state;
}

test('publish a signed draft once, without disclosing alert details', t => {
  const state = fixture(t);
  state.run();
  assert.deepEqual(state.writes.map(w => w.path), ['git/refs', 'graphql', 'pulls']);
  const { fileChanges, message } = state.writes[1].input.variables.input;
  assert.deepEqual(fileChanges.additions.map(f => f.path), ['headlamp-plugin/package-lock.json']);
  assert(message.body.includes('Signed-off-by: example[bot] <42+example[bot]@users.noreply.github.com>'));
  assert(state.pulls[0].draft);
  assert(state.pulls[0].body.includes('lib@2.0.0'));
  assert(state.pulls[0].body.includes('-123 bytes'));
  state.run();
  assert.equal(state.writes.length, 3);
});

test('stop when main has advanced or GitHub did not sign the commit', t => {
  const state = fixture(t);
  state.main = 'stale';
  assert.throws(state.run, /Main moved/);
  assert.equal(state.writes.length, 0);
  state.main = base;
  state.signed = false;
  assert.throws(state.run, /signature/);
  assert.equal(state.pulls.length, 0);
});

test('do not overwrite outside commits or PRs', t => {
  const state = fixture(t);
  state.run();
  state.pulls[0].user = { login: 'contributor' };
  assert.throws(state.run, /Unexpected PR/);
  state.pulls[0].user = bot;
  const previous = state.pulls[0].body;
  state.pulls[0].body = 'Manual edit';
  assert.throws(state.run, /description edited/);
  state.pulls[0].body = previous;
  state.diff.commits[0].author = { login: 'contributor' };
  assert.throws(state.run, /outside changes/);
  assert.equal(state.writes.length, 3);
});

test('ignore an old branch left behind after a merge', t => {
  const state = fixture(t);
  state.branches.push({ ref: 'refs/heads/dependabot/renovate-npm-security-122', object: { sha: 'old' } });
  state.run();
  assert.equal(state.writes[0].input.ref, 'refs/heads/' + branch);
  assert.equal(state.branches[1].object.sha, 'old');
});

test('close only a redundant PR that the bot still owns', t => {
  const state = fixture(t);
  state.run();
  state.pulls[0].user = { login: 'contributor' };
  assert.throws(state.retire, /Unexpected PR/);
  state.pulls[0].user = bot;
  state.retire();
  assert.deepEqual(state.writes.slice(3), [{ path: 'pulls/1', input: { state: 'closed' }, method: 'PATCH' }]);
});

test('return an existing PR to draft before adding an override', t => {
  const state = fixture(t);
  state.run();
  state.diff.files[0].sha = 'changed';
  state.pulls[0].draft = false;
  state.run();
  assert(state.writes[3].input.query.includes('convertPullRequestToDraft'));
  assert(state.writes[4].input.query.includes('createCommitOnBranch'));
  assert.equal(state.pulls.length, 1);
});

test('reject branches outside the repair namespace before any GitHub writes', t => {
  const state = fixture(t);
  for (const ref of ['renovate/npm-security-123', 'dependabot/npm_and_yarn/lib-2',
    'dependabot/renovate-npm-security-123/extra', 'dependabot/renovate-npm-security-']) {
    state.input = { branch: ref };
    assert.throws(state.run, /Unexpected branch/);
  }
  assert.deepEqual(state.writes, []);
});
