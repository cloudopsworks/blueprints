'use strict';

const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');
const {mkdirSync, mkdtempSync, rmSync, writeFileSync} = require('node:fs');
const {tmpdir} = require('node:os');
const {join} = require('node:path');
const {test} = require('node:test');

const root = join(__dirname, '../..');
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const source = (file, query) => execFileSync('yq', ['-r', query, join(root, file)], {encoding: 'utf8'});
const guard = new AsyncFunction('core', 'process', source(
  'ci/config/action.yml',
  '.runs.steps[] | select(.name == "Validate native deployment selection") | .with.script',
));
const selector = new AsyncFunction('core', 'exec', 'require', 'process', source(
  'ci/common/deploy-target/action.yml', '.runs.steps[0].with.script',
));
const blueGreen = new AsyncFunction('exec', 'require', 'process', source(
  'ci/config/action.yml',
  '.runs.steps[] | select(.name == "Reject unsupported native blue/green") | .with.script',
));
const yq = {getExecOutput: async (cmd, args) => ({stdout: execFileSync(cmd, args, {encoding: 'utf8'})})};

const persistent = {
  EXPECTED_CLOUD: 'AZURE', CONFIGURED_CLOUD: 'AZURE',
  EXPECTED_CLOUD_TYPE: 'webapp', CONFIGURED_CLOUD_TYPE: 'webapp',
  EXPECTED_DEPLOYMENT_NAME: 'develop/dev', CONFIGURED_DEPLOYMENT_NAME: 'develop/dev',
  DISABLED: 'false', LIBRARY: 'false', PUBLICATION_PREVIEW: 'false',
  GITHUB_EVENT_NAME: 'push', SAME_REPOSITORY: 'false', PREVIEW_ENABLED: 'false',
};
const preview = {
  ...persistent,
  EXPECTED_CLOUD: 'DIGITALOCEAN', CONFIGURED_CLOUD: 'DIGITALOCEAN',
  EXPECTED_CLOUD_TYPE: 'kubernetes', CONFIGURED_CLOUD_TYPE: 'kubernetes',
  PUBLICATION_PREVIEW: 'true', GITHUB_EVENT_NAME: 'pull_request',
  SAME_REPOSITORY: 'true', PREVIEW_ENABLED: 'true',
};

async function validate(env) {
  let failure;
  await guard({setFailed: message => { failure = message; }}, {env});
  return failure;
}

test('persistent native deployment only accepts existing release triggers', async () => {
  for (const event of ['push', 'create', 'workflow_dispatch']) {
    assert.equal(await validate({...persistent, GITHUB_EVENT_NAME: event}), undefined, event);
  }
});

test('native registry preview accepts an enabled same-repository pull request', async () => {
  assert.equal(await validate(preview), undefined);
});

test('rejects inconsistent or disabled native targets in deploy and preview workflows', async () => {
  for (const env of [persistent, preview]) {
    for (const change of [
      {CONFIGURED_CLOUD: 'AWS'}, {EXPECTED_CLOUD_TYPE: 'static'},
      {EXPECTED_CLOUD_TYPE: '', CONFIGURED_CLOUD_TYPE: ''},
      {EXPECTED_CLOUD_TYPE: 'none', CONFIGURED_CLOUD_TYPE: 'none'},
      {CONFIGURED_DEPLOYMENT_NAME: 'release/prod'},
      {EXPECTED_DEPLOYMENT_NAME: '', CONFIGURED_DEPLOYMENT_NAME: ''},
      {DISABLED: 'true'}, {DISABLED: ''}, {LIBRARY: 'true'},
    ]) {
      assert.match(await validate({...env, ...change}), /does not match/, JSON.stringify(change));
    }
  }
});

test('rejects untrusted native preview events or invalid preview flags', async () => {
  for (const [env, change] of [
    [persistent, {GITHUB_EVENT_NAME: 'pull_request'}],
    [persistent, {GITHUB_EVENT_NAME: 'pull_request_target'}],
    [persistent, {PUBLICATION_PREVIEW: '1'}],
    [preview, {GITHUB_EVENT_NAME: 'push'}],
    [preview, {SAME_REPOSITORY: 'false'}],
    [preview, {PREVIEW_ENABLED: 'false'}],
  ]) {
    assert.match(await validate({...env, ...change}), /Unsupported event|same-repository/, JSON.stringify(change));
  }
});

async function select(config) {
  const directory = mkdtempSync(join(tmpdir(), 'blueprints-selection-'));
  try {
    const vars = join(directory, '.cloudopsworks/vars');
    mkdirSync(vars, {recursive: true});
    writeFileSync(join(vars, 'inputs-global.yaml'), JSON.stringify(config));
    const outputs = {};
    const core = {setOutput: (name, value) => { outputs[name] = value; }};
    await selector(core, yq, require, {env: {SOURCE_PATH: directory}});
    return outputs;
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
}

test('native blue/green guard reads the selected environment and rejects enabled values', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'blueprints-blue-green-'));
  try {
    const vars = join(directory, '.cloudopsworks/vars');
    mkdirSync(vars, {recursive: true});
    const file = join(vars, 'inputs-dev.yaml');
    const env = {SOURCE: directory, WORKSPACE: 'dev', CLOUD: 'AZURE'};
    for (const setting of [undefined, null, false, {enabled: false}]) {
      writeFileSync(file, JSON.stringify({blue_green: setting}));
      await assert.doesNotReject(blueGreen(yq, require, {env}));
    }
    for (const setting of [true, {}, {enabled: true}, {enabled: 'false'}]) {
      writeFileSync(file, JSON.stringify({blue_green: setting}));
      await assert.rejects(blueGreen(yq, require, {env}), /blue\/green is not supported/);
    }
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
});

test('maintains AWS, GCP, Azure and DigitalOcean selector and image behavior', async () => {
  for (const [cloud, selected, target, image] of [
    ['aws', 'lambda', 'lambda', false],
    ['aws', 'beanstalk', 'beanstalk', false],
    ['aws', 'eks', 'kubernetes', true],
    ['aws', 'device-farm', 'device-farm', false],
    ['gcp', 'gke', 'kubernetes', true],
    ['gcp', 'cloudrun', 'cloudrun', true],
    ['gcp', 'appengine', 'appengine', false],
    ['gcp', 'firebase-test-lab', 'firebase-test-lab', false],
    ['azure', 'aks', 'kubernetes', true],
    ['azure', 'webapp', 'webapp', true],
    ['azure', 'function', 'function', false],
    ['azure', 'containerapps', 'containerapp', true],
    ['digitalocean', 'doks', 'kubernetes', true],
    ['digitalocean', 'appplatform', 'appplatform', true],
    ['digitalocean', 'static', 'static', false],
    ['aws | gcp | azure | digitalocean', 'webapp | appplatform', 'none', false],
  ]) {
    const expected = {cloud: cloud.includes('|') ? 'NONE' : cloud.toUpperCase(),
      cloud_type: target, container_enabled: image};
    assert.deepEqual(await select({cloud, cloud_type: selected}), expected, `${cloud}:${selected}`);
  }
});

test('preview needs an image independently of the primary native target', async () => {
  const outputs = await select({cloud: 'digitalocean', cloud_type: 'static', preview: {enabled: true}});
  assert.equal(outputs.container_enabled, true);
});

test('Azure companion APIs do not change the application target', async () => {
  const outputs = await select({cloud: 'azure', cloud_type: 'webapp', apis: {enabled: true}});
  assert.deepEqual(outputs, {cloud: 'AZURE', cloud_type: 'webapp', container_enabled: true});
});

test('rejects the explicitly unsupported provider combinations and features', async () => {
  for (const [config, expected] of [
    [{cloud: 'digitalocean', cloud_type: 'lambda'}, /Functions/],
    [{cloud: 'digitalocean', cloud_type: 'apim'}, /API gateway policies/],
    [{cloud: 'digitalocean', cloud_type: 'static', apis: {enabled: true}}, /API gateway policies/],
    [{cloud: 'digitalocean', cloud_type: 'device-farm'}, /device testing/],
    [{cloud: 'digitalocean', cloud_type: 'firebase-test-lab'}, /device testing/],
    [{cloud: 'digitalocean', flutter: {}}, /device testing/],
    [{cloud: 'azure', cloud_type: 'device-farm'}, /Unsupported AZURE/],
    [{cloud: 'azure', cloud_type: 'constructor'}, /Unsupported AZURE/],
    [{cloud: 'azure', cloud_type: 'apim', apis: {enabled: true}}, /Azure API Management is managed separately/],
    [{cloud: 'azure', cloud_type: 'webapp', blue_green: true}, /blue\/green/],
    [{cloud: 'digitalocean', cloud_type: 'static', gitops: {enabled: true}}, /GitOps/],
    [{cloud: 'azure', cloud_type: 'webapp', preview: 'true'}, /must be mappings/],
  ]) {
    await assert.rejects(select(config), expected, JSON.stringify(config));
  }
});
