// ci-ok is the one required status (DAN-885): a plain job named ci-ok that
// needs every other job of the only pull request workflow and passes only when
// each of them succeeded. The workflows are read with a real YAML parser, so
// quoting, escapes, flow style and anchors cannot hide a job or a trigger.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { parseDocument } from 'yaml';

const dir = new URL('../.github/workflows/', import.meta.url);
const isMap = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

// Parses one workflow; fails on any YAML error, duplicate key or a document
// that is not a mapping.
function workflowOf(text) {
  const doc = parseDocument(text, { uniqueKeys: true, merge: true });
  assert.equal(doc.errors.length, 0, doc.errors.map((e) => e.message).join('; '));
  const value = doc.toJS({ maxAliasCount: 100 });
  assert.ok(isMap(value), 'workflow is a mapping');
  return value;
}

// Event names of a workflow. `on` may also arrive as the key "true" (YAML 1.1
// reads on as a boolean); exactly one of the two must be present.
function eventsOf(wf) {
  const keys = ['on', 'true'].filter((k) => Object.hasOwn(wf, k));
  assert.equal(keys.length, 1, 'workflow has exactly one on key');
  const on = wf[keys[0]];
  if (typeof on === 'string') return [on];
  if (Array.isArray(on)) {
    assert.ok(on.length > 0 && on.every((e) => typeof e === 'string'), 'on list holds event names');
    return on;
  }
  assert.ok(isMap(on) && Object.keys(on).length > 0, 'on is a name, a list or a mapping');
  return Object.keys(on);
}

// Jobs of a workflow as a name -> job mapping.
function jobsOf(wf) {
  assert.ok(isMap(wf.jobs) && Object.keys(wf.jobs).length > 0, 'workflow has jobs');
  for (const [name, job] of Object.entries(wf.jobs)) assert.ok(isMap(job), `job ${name} is a mapping`);
  return wf.jobs;
}

const needsOf = (job) => (typeof job.needs === 'string' ? [job.needs] : job.needs ?? []);

// Events another workflow may have: the engineering gate callers and events
// that never run on a pull request. Anything else (pull_request, push,
// merge_group, pull_request_review, ...) would run jobs ci-ok cannot see.
const ALLOWED = new Set(['workflow_call', 'workflow_dispatch', 'schedule', 'pull_request_target', 'issue_comment']);
const strayEvents = (text) => eventsOf(workflowOf(text)).filter((e) => !ALLOWED.has(e));

const workflow = workflowOf(readFileSync(new URL('ci.yml', dir), 'utf8'));
const ciOk = jobsOf(workflow)['ci-ok'];
const script = ciOk?.steps?.find((s) => typeof s?.run === 'string' && s.run.includes('# ci-ok:begin'))?.run;

const run = (value, allowSkipped = '') => {
  const env = { PATH: process.env.PATH, NEEDS: value, ALLOW_SKIPPED: allowSkipped };
  const r = spawnSync('bash', ['-c', script], { env, encoding: 'utf8' });
  return { code: r.status, out: r.stdout + r.stderr };
};
const needs = (o) => JSON.stringify(Object.fromEntries(Object.entries(o).map(([k, v]) => [k, { result: v, outputs: {} }])));

const cases = [
  ['one failure', needs({ a: 'success', b: 'failure' }), 1],
  ['cancelled', needs({ a: 'success', b: 'cancelled' }), 1],
  ['skipped', needs({ a: 'success', b: 'skipped' }), 1],
  ['unknown result', needs({ a: 'neutral' }), 1],
  ['job without result', JSON.stringify({ a: { outputs: {} } }), 1],
  ['result null', JSON.stringify({ a: { result: null } }), 1],
  ['job value is a string', JSON.stringify({ a: 'success' }), 1],
  ['result is a number', JSON.stringify({ a: { result: 1 } }), 1],
  ['result with a trailing space', needs({ a: 'success ' }), 1],
  ['empty needs', '{}', 1],
  ['empty string', '', 1],
  ['invalid JSON', '{a:', 1],
  ['array instead of object', '[]', 1],
  ['null', 'null', 1],
  ['failure with a space and quote in the name', needs({ 'x "y"': 'failure' }), 1],
  ['all success', needs({ a: 'success', b: 'success' }), 0],
  ['job name with a space and quote', needs({ 'x "y"': 'success' }), 0],
  // ALLOW_SKIPPED (DAN-880): dependency-review may be skipped off pull requests only.
  ['skipped dependency-review on a pull request', needs({ s: 'success', 'dependency-review': 'skipped' }), 1, ''],
  ['allowed skip of dependency-review', needs({ s: 'success', 'dependency-review': 'skipped' }), 0, 'dependency-review'],
  ['allowed job that failed', needs({ 'dependency-review': 'failure' }), 1, 'dependency-review'],
  ['allowed job that was cancelled', needs({ 'dependency-review': 'cancelled' }), 1, 'dependency-review'],
  ['another job skipped', needs({ 'secret-scan': 'skipped', 'dependency-review': 'skipped' }), 1, 'dependency-review'],
  ['build-test skipped', needs({ 'build-test': 'skipped', 'dependency-review': 'success' }), 1, 'dependency-review'],
  ['allow list names a job not in needs', needs({ a: 'success' }), 1, 'typo'],
  ['allow list with spaces, tab, CRLF and newlines', needs({ a: 'skipped', b: 'skipped', c: 'success' }), 0, ' a\r\n\tb \n'],
  ['allow list with a near name', needs({ 'dependency-review': 'skipped', 'dependency-revie': 'success' }), 1, 'dependency-revie'],
  ['allow list with NBSP', needs({ 'dependency-review': 'skipped' }), 1, 'dependency-review\u00a0'],
  ['allow list with DEL', needs({ 'dependency-review': 'skipped' }), 1, 'dependency-review\u007f'],
  ['allow list with inherited key names', needs({ a: 'skipped' }), 1, 'toString __proto__'],
];

for (const [name, value, code, allow = ''] of cases) {
  test(`ci-ok ${code === 0 ? 'passes' : 'fails'}: ${name}`, () => {
    assert.equal(typeof script, 'string', 'ci-ok has a step with the ci-ok:begin block');
    const r = run(value, allow);
    assert.equal(r.code, code, r.out);
  });
}

test('ci-ok names the failing job, not the good one', () => {
  const r = run(needs({ good: 'success', bad: 'failure' }));
  assert.match(r.out, /::error::job bad result: failure/);
  assert.doesNotMatch(r.out, /::error::.*good/);
});

test('ci-ok explains input that is not a non-empty object', () => {
  assert.match(run('null').out, /::error::needs must be a non-empty JSON object/);
});

// Workflows another PR could add: each must be refused by the trigger check.
const strays = [
  ['double-quoted on', '"on": pull_request\njobs: { x: { runs-on: u } }\n', ['pull_request']],
  ['single-quoted on with a list', "'on': [push]\njobs: { x: { runs-on: u } }\n", ['push']],
  ['escaped event name in a list', 'on: ["\\u0070ull_request"]\njobs: { x: { runs-on: u } }\n', ['pull_request']],
  ['escaped event name as a string', 'on: "pull\\u005frequest"\njobs: { x: { runs-on: u } }\n', ['pull_request']],
  ['true key (YAML 1.1 on)', 'true: push\njobs: { x: { runs-on: u } }\n', ['push']],
  ['mapping after jobs', 'jobs: { x: { runs-on: u } }\non:\n  merge_group: {}\n', ['merge_group']],
  ['review event', 'on: [pull_request_review]\njobs: { x: { runs-on: u } }\n', ['pull_request_review']],
  ['anchor and alias', 'x-ev: &ev pull_request\non: [*ev]\njobs: { x: { runs-on: u } }\n', ['pull_request']],
  ['gate callers stay allowed', 'on: [pull_request_target, issue_comment]\njobs: { x: { runs-on: u } }\n', []],
  ['reusable and scheduled stay allowed', 'on:\n  workflow_call: { inputs: {} }\n  schedule: [{ cron: "0 5 * * 1" }]\n  workflow_dispatch:\njobs: { x: { runs-on: u } }\n', []],
];
for (const [name, text, found] of strays) {
  test(`trigger check ${found.length ? 'refuses' : 'allows'}: ${name}`, () => {
    assert.deepEqual(strayEvents(text), found);
  });
}

const unreadable = [
  ['no on key', 'jobs: { x: { runs-on: u } }\n'],
  ['both on and true', 'on: push\ntrue: push\njobs: { x: { runs-on: u } }\n'],
  ['duplicate on key', 'on: workflow_call\non: push\njobs: { x: { runs-on: u } }\n'],
  ['on is a number', 'on: 1\njobs: { x: { runs-on: u } }\n'],
  ['on list with a mapping', 'on: [{ push: {} }]\njobs: { x: { runs-on: u } }\n'],
  ['empty on mapping', 'on: {}\njobs: { x: { runs-on: u } }\n'],
  ['invalid YAML', 'on: [push\njobs: {}\n'],
  ['document is a list', '- on: push\n'],
];
for (const [name, text] of unreadable) {
  test(`trigger check fails closed: ${name}`, () => {
    assert.throws(() => strayEvents(text));
  });
}

// Jobs that a line-based reader missed are plain jobs to the parser.
test('jobs are read in any YAML spelling', () => {
  const wf = workflowOf("on: push\njobs:\n  a: { runs-on: u }\n  'qa-extra':\n    runs-on: u\n  \"b\": { runs-on: u, needs: a }\n  c: &c { runs-on: u }\n  d: *c\n");
  assert.deepEqual(Object.keys(jobsOf(wf)), ['a', 'qa-extra', 'b', 'c', 'd']);
  assert.deepEqual(needsOf(jobsOf(wf).b), ['a']);
  const crlf = workflowOf('on: push\r\njobs: # all\r\n  a: # first\r\n    runs-on: u\r\n  b:\r\n    needs:\r\n      - a\r\n');
  assert.deepEqual(Object.keys(jobsOf(crlf)), ['a', 'b']);
  assert.deepEqual(needsOf(jobsOf(crlf).b), ['a']);
  assert.throws(() => jobsOf(workflowOf('on: push\njobs:\n  a: { runs-on: u }\n  a: { runs-on: v }\n')));
  assert.throws(() => jobsOf(workflowOf('on: push\njobs:\n\ta: { runs-on: u }\n')));
  assert.throws(() => jobsOf(workflowOf('on: push\njobs:\n  a: run\n')));
});

test('ci-ok is a plain job named ci-ok that runs always over every other job', () => {
  const jobs = jobsOf(workflow);
  assert.ok(isMap(ciOk), 'ci.yml has a ci-ok job');
  assert.equal(ciOk.name, 'ci-ok');
  assert.ok(ciOk['runs-on'], 'ci-ok runs on a runner');
  assert.equal(ciOk.uses, undefined, 'ci-ok is not a reusable workflow call');
  assert.ok(['always()', '${{ always() }}'].includes(ciOk.if), `ci-ok if: ${ciOk.if}`);
  const step = ciOk.steps.find((s) => s.run === script);
  assert.equal(step.env?.NEEDS, '${{ toJSON(needs) }}');
  assert.equal(step.env?.ALLOW_SKIPPED, "${{ github.event_name != 'pull_request' && 'dependency-review' || '' }}");
  const others = Object.keys(jobs).filter((j) => j !== 'ci-ok');
  assert.ok(others.length > 0);
  assert.deepEqual([...needsOf(ciOk)].sort(), others.sort());
});

test('ci.yml itself runs on pull requests', () => {
  assert.ok(eventsOf(workflow).includes('pull_request'));
});

// needs cannot see another workflow, so ci.yml is the only one that runs on a
// pull request, push or merge queue.
test('no other workflow runs jobs that ci-ok cannot see', () => {
  for (const file of readdirSync(dir).filter((f) => /\.ya?ml$/i.test(f) && f !== 'ci.yml')) {
    assert.deepEqual(strayEvents(readFileSync(new URL(file, dir), 'utf8')), [], file);
  }
});

// DAN-880: secret scan and dependency review are the reusable workflows of
// ductura/zajednicke-provjere, called at one full SHA; ci-ok needs both.
const shared = (name) => new RegExp(`^ductura/zajednicke-provjere/\\.github/workflows/${name}\\.yml@([0-9a-f]{40})$`);
test('secret-scan and dependency-review call ductura/zajednicke-provjere at one SHA', () => {
  const jobs = jobsOf(workflow);
  const scan = shared('secret-scan').exec(jobs['secret-scan']?.uses ?? '');
  const review = shared('dependency-review').exec(jobs['dependency-review']?.uses ?? '');
  assert.ok(scan && review, 'both jobs call the shared workflows');
  assert.equal(scan[1], review[1]);
  assert.equal(jobs['secret-scan'].if, undefined, 'secret-scan runs on every event');
  assert.equal(jobs['dependency-review'].if, "${{ github.event_name == 'pull_request' }}");
  for (const j of ['secret-scan', 'dependency-review']) assert.ok(needsOf(ciOk).includes(j), j);
});

// Same pattern as PINNED in ductura/zajednicke-provjere scripts/pin-check.mjs; local paths
// and docker:// are refused, since this repository uses neither.
const PINNED = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.\/-]+@[0-9a-f]{40}$/;
const usesOf = (wf) => Object.values(jobsOf(wf)).flatMap((job) => [
  ...(Object.hasOwn(job, 'uses') ? [job.uses] : []),
  ...(Array.isArray(job.steps) ? job.steps.filter((s) => isMap(s) && Object.hasOwn(s, 'uses')).map((s) => s.uses) : []),
]);
const unpinned = (wf) => usesOf(wf).filter((u) => typeof u !== 'string' || !PINNED.test(u));

const sha = 'a'.repeat(40);
const refs = [
  [`actions/checkout@${sha}`, true],
  [`ductura/zajednicke-provjere/.github/workflows/x.yml@${sha}`, true],
  ['actions/checkout@v4', false],
  ['actions/checkout@main', false],
  [`actions/checkout@${sha.slice(1)}`, false],
  [`actions/checkout@${sha.toUpperCase()}`, false],
  [`actions/checkout@${sha}x`, false],
  [`actions/checkout@${sha} `, false],
  [`actions/checkout@ ${sha}`, false],
  ['./.github/workflows/x.yml', false],
  [`docker://alpine@sha256:${'b'.repeat(64)}`, false],
  ['docker://alpine:3', false],
];
for (const [ref, ok] of refs) {
  test(`pin check ${ok ? 'accepts' : 'refuses'}: ${JSON.stringify(ref)}`, () => {
    const wf = workflowOf(`on: push\njobs:\n  a:\n    runs-on: u\n    steps:\n      - uses: ${JSON.stringify(ref)}\n  b:\n    uses: ${JSON.stringify(ref)}\n`);
    assert.equal(unpinned(wf).length, ok ? 0 : 2);
  });
}
test('pin check refuses a uses that is not a string', () => {
  assert.equal(unpinned(workflowOf('on: push\njobs:\n  a: { uses: 1 }\n')).length, 1);
});

test('every uses in every workflow is pinned to a full SHA', () => {
  for (const file of readdirSync(dir).filter((f) => /\.ya?ml$/i.test(f))) {
    const wf = workflowOf(readFileSync(new URL(file, dir), 'utf8'));
    assert.ok(usesOf(wf).length > 0 || file !== 'ci.yml');
    assert.deepEqual(unpinned(wf), [], file);
  }
});

// Read-only token by default; a job may narrow it but never grant write.
const permissionProblems = (wf) => {
  const problems = [];
  if (!isMap(wf.permissions) || Object.keys(wf.permissions).length !== 1 || wf.permissions.contents !== 'read') {
    problems.push(`workflow permissions: ${JSON.stringify(wf.permissions)}`);
  }
  for (const [name, job] of Object.entries(jobsOf(wf))) {
    if (!Object.hasOwn(job, 'permissions')) continue;
    const p = job.permissions;
    if (!isMap(p) || Object.values(p).some((v) => v !== 'read' && v !== 'none')) problems.push(`job ${name}: ${JSON.stringify(p)}`);
  }
  return problems;
};
const perms = [
  ['contents: read', 'permissions:\n  contents: read\n', 0],
  ['missing', '', 1],
  ['write-all', 'permissions: write-all\n', 1],
  ['read-all', 'permissions: read-all\n', 1],
  ['contents: write', 'permissions:\n  contents: write\n', 1],
  ['extra key', 'permissions:\n  contents: read\n  issues: read\n', 1],
  ['empty', 'permissions: {}\n', 1],
  ['job write-all', 'permissions: { contents: read }\njobs2: &j { a: { runs-on: u, permissions: write-all } }\n', 1],
  ['job write', 'permissions: { contents: read }\njobs2: &j { a: { runs-on: u, permissions: { pull-requests: write } } }\n', 1],
  ['job empty and read', 'permissions: { contents: read }\njobs2: &j { a: { runs-on: u, permissions: {} }, b: { uses: x, permissions: { contents: read } } }\n', 0],
];
for (const [name, head, count] of perms) {
  test(`permission check ${count ? 'refuses' : 'accepts'}: ${name}`, () => {
    const jobs = head.includes('&j') ? 'jobs: *j\n' : 'jobs: { a: { runs-on: u } }\n';
    assert.equal(permissionProblems(workflowOf(`on: push\n${head}${jobs}`)).length, count);
  });
}

test('ci.yml has an explicit read-only token', () => {
  assert.deepEqual(permissionProblems(workflow), []);
});
