// Copyright ScyllaDB, Inc. SPDX-License-Identifier: Apache-2.0
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const test = require('node:test');
const yaml = require('js-yaml');
const load = name => yaml.load(readFileSync(join(__dirname, '../workflows', name), 'utf8'));

test('release dispatch interfaces expose the documented version input', () => {
  for (const [filename, verb] of [['release.yml', 'release'], ['release-dry-run.yml', 'preview']]) {
    const workflow = load(filename);
    assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch']);
    assert.deepEqual(workflow.on.workflow_dispatch.inputs, {'release-version': {
      description: `Version to ${verb}, e.g. v1.1.0; leave empty for the next patch`,
      required: false, type: 'string', default: ''
    }});
    assert.deepEqual(workflow.concurrency, {group: 'repository-release', 'cancel-in-progress': false});
    assert.deepEqual(workflow.permissions, {contents: 'read'});
  }
});

test('preview and validation cannot receive signing or publication credentials', () => {
  const preview = load('release-dry-run.yml');
  assert.equal(JSON.stringify(preview).includes('secrets.'), false);
  assert.equal(preview.jobs.preview.environment, undefined);
  const release = load('release.yml');
  assert.equal(JSON.stringify(release.jobs.validation).includes('secrets.'), false);
  assert.equal(release.jobs.validation.environment, undefined);
  assert.equal(release.jobs.release.environment, 'release');
  assert.equal(release.jobs.release.needs, 'validation');
  assert.match(release.jobs.release.if, /needs.validation.result == 'success'/);
  const keySteps = release.jobs.release.steps.filter(step => JSON.stringify(step).includes('secrets.GPG_'));
  assert.equal(keySteps.length, 1);
  assert.equal(keySteps[0].name, 'Prepare signed release');
});

test('sanitized log stage names are unique within each runner', () => {
  // capture.py uses exclusive file creation: a reused label would fail the run.
  for (const filename of ['release.yml', 'release-dry-run.yml']) {
    for (const job of Object.values(load(filename).jobs)) {
      const labels = job.steps.flatMap(step => [...(step.run ?? '').matchAll(/scripts\/release\/capture\.py\s+(\S+)/g)].map(match => match[1]));
      assert.equal(new Set(labels).size, labels.length, filename);
    }
  }
});

test('GitHub publication uses the protected publisher credential with read-only workflow tokens', () => {
  const {jobs} = load('release.yml');
  const publicationSteps = [];
  for (const [name, job] of Object.entries(jobs)) {
    assert.equal(job.permissions.contents, 'read', name);
    for (const step of job.steps) {
      if (JSON.stringify(step).includes('secrets.PUBLISHER_GITHUB_TOKEN')) {
        assert.equal(job.environment, 'release');
        assert.equal(step.env.GH_TOKEN, '${{ secrets.PUBLISHER_GITHUB_TOKEN }}');
        publicationSteps.push(step.name);
      }
    }
  }
  assert.deepEqual(publicationSteps, ['Push verified release refs', 'Publish verified release']);
});

test('published checkpoints bypass candidate checks that require unpublished refs', () => {
  const job = load('release.yml').jobs.validation;
  for (const name of ['Prepare unsigned validation candidate', 'Set npm release metadata',
    'Pack release artifact', 'Test exact release artifact', 'Check registry release policy']) {
    assert.equal(job.steps.find(step => step.name === name).if, "env.RELEASE_RESUME_COMMIT == ''", name);
  }
});

test('dependency execution has no signing, repository write, or npm publishing identity', () => {
  const {jobs} = load('release.yml');
  for (const name of ['validation', 'package', 'registry']) {
    assert.equal(jobs[name].permissions.contents, 'read', name);
    assert.equal(jobs[name].permissions['id-token'], undefined, name);
    assert.equal(jobs[name].environment, undefined, name);
    assert.equal(JSON.stringify(jobs[name]).includes('secrets.'), false, name);
  }
  assert.equal(jobs.release.permissions['id-token'], undefined);
  assert.equal(jobs.finalize.permissions['id-token'], undefined);
  for (const name of ['release', 'finalize']) {
    for (const step of jobs[name].steps) assert.doesNotMatch(step.run ?? '', /\bnpm\b/, name);
  }
  const enabled = Object.entries(jobs).filter(([, job]) => job.permissions?.['id-token'] === 'write');
  assert.deepEqual(enabled.map(([name]) => name), ['publish']);
  assert.equal(jobs.publish.if, "needs.package.outputs.publish_needed == 'true'");
  assert.deepEqual(jobs.publish.needs, ['release', 'package']);
  for (const step of jobs.publish.steps) {
    assert.doesNotMatch(step.run ?? '', /\bnpm (?:ci|pack|run|test)\b/);
    for (const command of (step.run ?? '').split('\n').filter(line => /\bnpm (?:install|publish)\b/.test(line))) {
      assert.match(command, /--ignore-scripts/);
    }
  }
  const download = jobs.publish.steps.find(step => step.name === 'Download smoke-tested tarball');
  assert.equal(download.with['artifact-ids'], '${{ needs.package.outputs.artifact_id }}');
  assert.equal(jobs.publish.env.EXPECTED_INTEGRITY, '${{ needs.package.outputs.integrity }}');
  const steps = jobs.publish.steps.map(step => step.name);
  assert.ok(steps.indexOf('Verify tarball integrity and metadata') < steps.indexOf('Publish verified tarball without lifecycle scripts'));
  assert.match(jobs.registry.if, /needs.publish.result == 'skipped'.*needs.package.outputs.publish_needed == 'false'/);
  assert.match(jobs.finalize.if, /needs.registry.result == 'success'/);
});

test('retry completion permits matching published packages and blocks failed publication', () => {
  const {jobs} = load('release.yml');
  const registry = new Function('needs', 'always', `return (${jobs.registry.if});`);
  const finalize = new Function('needs', 'always', `return (${jobs.finalize.if});`);
  for (const publish of ['success', 'skipped', 'failure', 'cancelled']) {
    for (const needed of ['true', 'false']) {
      for (const packaged of ['success', 'failure', 'cancelled', 'skipped']) {
        const result = registry({package: {result: packaged, outputs: {publish_needed: needed}},
          publish: {result: publish}}, () => true);
        assert.equal(result, packaged === 'success' &&
          (publish === 'success' || (publish === 'skipped' && needed === 'false')));
      }
    }
  }
  for (const release of ['success', 'failure', 'cancelled', 'skipped']) {
    for (const registry of ['success', 'failure', 'cancelled', 'skipped']) {
      assert.equal(finalize({release: {result: release}, registry: {result: registry}}, () => true),
        release === 'success' && registry === 'success');
    }
  }
  assert.equal(jobs.finalize.env.RELEASE_RESUME_COMMIT, '${{ needs.release.outputs.checkpoint }}');
  assert.match(jobs.finalize.steps.find(step => step.name === 'Recheck protected publication checkpoint').run,
    /pipeline.py check-publication/);
});
