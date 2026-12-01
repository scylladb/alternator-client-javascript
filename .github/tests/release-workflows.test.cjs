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

test('published checkpoints bypass candidate checks that require unpublished refs', () => {
  const job = load('release.yml').jobs.validation;
  for (const name of ['Prepare unsigned validation candidate', 'Set npm release metadata',
    'Pack release artifact', 'Test exact release artifact', 'Check registry release policy']) {
    assert.equal(job.steps.find(step => step.name === name).if, "env.RELEASE_RESUME_COMMIT == ''", name);
  }
});
