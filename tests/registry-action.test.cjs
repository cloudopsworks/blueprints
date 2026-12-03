const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const document = JSON.parse(execFileSync('yq', [
  '-o=json', '.', path.join(__dirname, '../cd/deploy/container/action.yml'),
], {encoding: 'utf8'}));
const steps = document.runs.steps;
const AsyncFunction = (async () => {}).constructor;
const sha = 'a'.repeat(40);
const digest = 'sha256:' + 'b'.repeat(64);
const pr = (base = 17) => ({
  eventName: 'pull_request',
  payload: {pull_request: {head: {repo: {id: 17}}, base: {repo: {id: base}}}},
  sha, runId: 10,
});

async function invoke(id, env, opts = {}) {
  const {
    context = {eventName: 'push', payload: {}},
    exec = {getExecOutput(command, args) {
      assert.equal(command, 'yq');
      return {stdout: execFileSync(command, args, {encoding: 'utf8'})};
    }},
  } = opts;
  const outputs = {};
  const core = {
    setOutput(key, value) { outputs[key] = value; },
    summary: {addHeading() { return this; }, addCodeBlock() { return this; }, write() {}},
  };
  const script = steps.find(step => step.id === id).with.script;
  await new AsyncFunction('require', 'core', 'exec', 'context', 'process', script)(
    require, core, exec, context, {env},
  );
  return outputs;
}

function workspace(t, provider = 'azure') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-registry-test.'));
  t.after(() => fs.rmSync(root, {force: true, recursive: true}));
  const vars = path.join(root, 'source', '.cloudopsworks', 'vars');
  fs.mkdirSync(path.join(vars, 'preview'), {recursive: true});
  fs.writeFileSync(path.join(vars, 'inputs-global.yaml'), 'cloud: ' + provider + '\n');
  fs.writeFileSync(path.join(vars, 'inputs-dev.yaml'), '{}\n');
  fs.writeFileSync(path.join(vars, 'preview', 'inputs.yaml'), '{}\n');
  return {
    GITHUB_WORKSPACE: root, RUNNER_TEMP: root,
    DEPLOY_SOURCE: 'source', DEPLOY_PROVIDER: provider.toUpperCase(), DEPLOY_ENVIRONMENT: 'dev',
    PREVIEW: 'false', DEFAULT_REGISTRY: 'azurereg.azurecr.io',
    PROJECT_OWNER: 'Workgroup', PROJECT_KEY: 'Repo',
  };
}

function artifact(env, tags) {
  const download = path.join(env.RUNNER_TEMP, 'download');
  fs.mkdirSync(download);
  fs.writeFileSync(path.join(download, 'docker-image.tar'), 'mock-image');
  fs.writeFileSync(path.join(download, 'docker-tags.list'), tags);
  return {...env, RUN_DIR: env.RUNNER_TEMP};
}

test('existing composite uses one Crane setup and artifact download', () => {
  assert.equal(steps.filter(step => step.name === 'Set Crane Binary').length, 1);
  assert.equal(steps.filter(step => step.uses === 'actions/download-artifact@v8').length, 1);
  assert.equal(document.outputs.image.value, '${{ steps.publish_native.outputs.image }}');
});

test('Azure registry login is legacy unless it explicitly opts into federation', () => {
  const condition = steps.find(step => step.id === 'native').if;
  const native = new Function('inputs', 'return ' + condition);
  const baseline = {cloud: 'AZURE', native_publication: document.inputs.native_publication.default,
    azure_tenant_id: '', azure_subscription_id: '', azure_service_secret: '',
    default_registry_address: 'ghcr.io', token: 'test-github-token'};
  assert.equal(native(baseline), false, 'existing Azure caller publishing to GHCR with only a GitHub token');
  assert.equal(native({...baseline, default_registry_address: 'azurereg.azurecr.io', azure_service_secret: 'test-secret'}), false);
  assert.equal(native({...baseline, native_publication: 'true'}), true, 'missing federation vars must not cause a legacy fallback');
  assert.equal(native({...baseline, azure_tenant_id: 'test-tenant'}), true, 'existing candidate federation callers still opt in');
  assert.equal(native({...baseline, azure_subscription_id: 'test-subscription'}), true);
  assert.equal(native({...baseline, cloud: 'DIGITALOCEAN'}), true);
  for (const cloud of ['GITHUB', 'AWS', 'GCP']) assert.equal(native({...baseline, cloud}), false);
});

test('selects Azure owner/name and DigitalOcean registry/owner-name', async t => {
  const azure = workspace(t);
  assert.equal((await invoke('native', azure)).repository, 'azurereg.azurecr.io/workgroup/repo');
  const digitalocean = workspace(t, 'digitalocean');
  fs.writeFileSync(path.join(digitalocean.GITHUB_WORKSPACE, 'source/.cloudopsworks/vars/inputs-dev.yaml'),
    'container_registry: registry.digitalocean.com/override\n');
  const route = await invoke('native', digitalocean);
  assert.equal(route.host, 'registry.digitalocean.com');
  assert.equal(route.repository, 'registry.digitalocean.com/override/workgroup-repo');
  await assert.rejects(() => invoke('native', {...azure, DEFAULT_REGISTRY: 'azurereg.azurecr.io/evil'}), /Expected a bare/);
});

test('preview is same-repo only and cannot use a release tag', async t => {
  const env = {...workspace(t), PREVIEW: 'true'};
  await invoke('native', env, {context: pr()});
  await assert.rejects(() => invoke('native', env, {context: pr(99)}), /same-repository/);
  await assert.rejects(() => invoke('native', {...env, PREVIEW: 'false'}, {context: pr()}), /same-repository/);
  const route = await invoke('registry_tags', artifact(env, 'latest\nrelease\n'), {context: pr()});
  assert.deepEqual(JSON.parse(route.tags), ['preview-10-' + sha]);
});

test('legacy tag format is validated, deduplicated, and cannot inject arguments', async t => {
  const env = artifact(workspace(t), '1.2.3\nlatest\nlatest\n');
  assert.deepEqual(JSON.parse((await invoke('registry_tags', env)).tags), ['1.2.3', 'latest']);
  fs.writeFileSync(path.join(env.RUN_DIR, 'download/docker-tags.list'), '--insecure\n');
  await assert.rejects(() => invoke('registry_tags', env), /Invalid tags/);
});

test('only the verified published digest gets secondary tags', async t => {
  const env = artifact(workspace(t), 'latest\n');
  env.REGISTRY_REPOSITORY = 'azurereg.azurecr.io/workgroup/repo';
  env.TAGS = '["1.2.3","latest"]';
  const image = env.REGISTRY_REPOSITORY + '@' + digest;
  const calls = [];
  const mock = (actual, reported = digest) => ({
    getExecOutput(command, args) {
      assert.equal(command, 'crane');
      calls.push(args);
      if (args[0] === 'push') fs.writeFileSync(args[2], actual);
      return {stdout: args[0] === 'digest' ? reported + '\n' : ''};
    },
  });
  const published = await invoke('publish_native', env, {exec: mock(image)});
  assert.equal(published.image, image);
  assert.deepEqual(calls.slice(1), [['digest', image], ['tag', image, 'latest']]);
  await assert.rejects(() => invoke('publish_native', env, {exec: mock('other/repo@' + digest)}), /selected registry/);
  await assert.rejects(() => invoke('publish_native', env, {exec: mock(image, 'sha256:' + 'c'.repeat(64))}), /could not be verified/);
});

test('native image archives are tagged locally; legacy builds still resolve their configured registry', () => {
  for (const family of ['docker', 'nodejs']) {
    const action = JSON.parse(execFileSync('yq', ['-o=json', '.', path.join(__dirname, '../ci', family, 'container/action.yml')]));
    assert.equal(action.inputs.local_image_only.default, 'false');
    assert.equal(action.runs.steps.find(s => s.id === 'docker_registry').if, "inputs.local_image_only != 'true'");
    const build = action.runs.steps.find(s => s.uses === './bp/ci/container/build');
    assert.equal(build.with.docker_registry, "${{ inputs.local_image_only == 'true' && 'localhost' || steps.docker_registry.outputs.result }}");
  }
});
