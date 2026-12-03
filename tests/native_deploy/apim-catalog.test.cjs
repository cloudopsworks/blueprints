const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs/promises');
const os = require('node:os');
const p = require('node:path');
const { execFileSync } = require('node:child_process');
const data = require('../../cd/deploy/common/deployment-inputs.cjs');

const exec = { getExecOutput: async (cmd, args) => ({ stdout: execFileSync(cmd, args, { encoding: 'utf8' }) }) };
const globalDefaults = { resource_group: 'rg-existing', api_management_name: 'apim-existing', required_product_ids: ['platform-owned'] };
const definitions = [
  { name: 'orders', version: 'v1', file_name: 'orders', path: 'orders/v1', policy_xml: '<policies/>' },
  { name: 'orders', version: 'v2', file_name: 'nested/orders-v2', path: 'orders/v2', api_name: 'retained-old-id' },
];
const inputs = () => ({ azure: { apim: structuredClone(globalDefaults) }, azure_apim: structuredClone(definitions) });
const openApi = { openapi: '3.0.1', info: { title: 'Orders', version: 'v1' }, paths: {} };
const catalog = definitions.map(({ name, version }) => ({ name, version }));

async function fixture(t, apiFilesDir = 'specs') {
  const dir = await fs.realpath(await fs.mkdtemp(p.join(os.tmpdir(), 'blueprints-apim-catalog-')));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const config = p.join(dir, '.cloudopsworks/vars');
  const specs = p.join(dir, apiFilesDir);
  await fs.mkdir(p.join(config, 'apigw'), { recursive: true });
  await fs.mkdir(p.join(specs, 'nested'), { recursive: true });
  await fs.writeFile(p.join(config, 'apigw/apis-global.yaml'), JSON.stringify({ provider: 'aws', apis: catalog }));
  await fs.writeFile(p.join(specs, 'orders.yaml'), JSON.stringify(openApi));
  await fs.writeFile(p.join(specs, 'nested/orders-v2.yaml'), 'openapi: 3.0.1\ninfo: {title: Orders, version: v2}\npaths: {}\n');
  return { specs, config, read: (overlay, operation = 'deploy', env = {}, global = { api_files_dir: apiFilesDir }) =>
    data.readApimCatalog(exec, { config, source: dir, global }, overlay, { DEPLOY_VERSION: '1.2.3', ...env }, 'sample-app', operation) };
}

test('AWS stages only its own API definitions and environment settings from a mixed file', async t => {
  const { config, specs } = await fixture(t);
  const app = p.dirname(specs);
  const bp = p.join(app, 'bp');
  const dir = p.join(bp, 'terraform/aws/apigw');
  const templates = p.join(bp, 'terraform/aws/apigw_template');
  const environment = { environment: 'dev', aws: { stage: 'dev' }, tags: { team: 'orders' } };
  const aws = catalog.map(({ name, version }) => ({ name, version, file_name: version, mapping: 'aws/' + version }));
  const overlay = { ...environment, apigw_definitions: aws, ...inputs() };
  await fs.writeFile(p.join(config, 'apigw/apis-dev.yaml'), JSON.stringify(overlay));
  await fs.writeFile(p.join(config, 'inputs-global.yaml'), '{}');
  await fs.mkdir(p.join(dir, 'apifiles'), { recursive: true });
  await fs.mkdir(templates, { recursive: true });
  await fs.writeFile(p.join(templates, 'terragrunt.hcl'), '');
  for (const entry of aws) await fs.writeFile(p.join(dir, 'apifiles', entry.file_name + '.yaml'), JSON.stringify(openApi));

  const manifest = p.resolve(__dirname, '../../cd/deploy/api/aws/action.yml');
  const command = execFileSync('yq', ['-r', '.runs.steps[] | select(.name == "Copy configurations") | .run', manifest], { encoding: 'utf8' });
  execFileSync('bash', ['-e', '-o', 'pipefail', '-c', command], { env: {
    ...process.env, INPUTS_SOURCE_PATH: app, INPUTS_BLUEPRINT_PATH: bp, INPUTS_ENVIRONMENT: 'dev',
  } });
  for (const entry of aws) {
    const read = file => JSON.parse(execFileSync('yq', ['-o=json', '.', p.join(dir, entry.name, entry.version, file)]));
    assert.deepEqual(read('inputs-api.yaml'), entry);
    assert.deepEqual(read('inputs-cloud.yaml'), environment);
  }
});

test('Azure list selects each shared catalog version and reads specs from the configured folder', async t => {
  const { specs, read } = await fixture(t);
  await fs.writeFile(p.join(specs, 'orders.json'), JSON.stringify(openApi));
  const cfg = inputs();
  cfg.aws = { stage: 'dev' };
  const apis = await read(cfg);
  assert.deepEqual(Object.keys(apis), ['orders/v1', 'orders/v2']);
  assert.equal(apis['orders/v1'].api_name, 'sample-app-orders-v1');
  assert.equal(apis['orders/v1'].settings.content_format, 'openapi+json');
  assert.equal(apis['orders/v1'].settings.policy_xml, '<policies/>');
  assert.deepEqual(apis['orders/v1'].settings.required_product_ids, ['platform-owned']);
  assert.equal(apis['orders/v1'].artifact.openapi_path, p.join(specs, 'orders.json'));
  assert.equal(apis['orders/v2'].api_name, 'retained-old-id');
  assert.equal(apis['orders/v2'].settings.content_format, 'openapi');
  assert.equal(apis['orders/v2'].settings.api_management_name, 'apim-existing');
  assert.equal(apis['orders/v2'].artifact.openapi_path, p.join(specs, 'nested/orders-v2.yaml'));
});

test('default apifiles folder works, and destroy/unlock can use the same catalog after specs are removed', async t => {
  const { specs, read } = await fixture(t, 'apifiles');
  const deploy = await read(inputs(), 'deploy', {}, {});
  assert.equal(deploy['orders/v1'].artifact.openapi_path, p.join(specs, 'orders.yaml'));
  await fs.rm(specs, { recursive: true });
  for (const action of ['destroy', 'unlock']) {
    const apis = await read(inputs(), action);
    assert.deepEqual(Object.keys(apis), ['orders/v1', 'orders/v2']);
    assert.deepEqual(apis['orders/v1'].artifact, { version: '1.2.3', destroy: true });
  }
});

test('legacy explicit OpenAPI remains a singleton even when the AWS catalog exists', async t => {
  const { read } = await fixture(t);
  const legacyFixture = { azure: { apim: { ...globalDefaults, path: 'orders', openapi_path: 'specs/orders.yaml' } } };
  assert.equal(await read(legacyFixture), null);
  legacyFixture.apigw_definitions = [{ name: 'orders', version: 'v1', file_name: 'orders', mapping: 'aws/orders' }];
  assert.equal(await read(legacyFixture), null);
  delete legacyFixture.azure.apim.openapi_path;
  assert.equal(await read(legacyFixture, 'destroy'), null);
  assert.equal(await read(legacyFixture, 'unlock'), null);
  const mixed = inputs();
  mixed.azure.apim.openapi_path = 'specs/orders.yaml';
  await assert.rejects(read(mixed), /Do not mix legacy/);
});

test('Azure path defaults to name/version and ignores AWS API definitions', async t => {
  const { read } = await fixture(t);
  const overlay = inputs();
  const [first, second] = overlay.azure_apim;
  first.path = 'example/orders/one';
  first.display_name = 'Orders first edition';
  delete second.path;
  const apis = await read(overlay);
  assert.equal(apis['orders/v1'].settings.path, 'example/orders/one');
  assert.equal(apis['orders/v1'].settings.display_name, 'Orders first edition');
  assert.equal(apis['orders/v2'].settings.path, 'orders/v2');
  assert.deepEqual(await read({ ...overlay, apigw_definitions: [
    { name: 'orders', version: 'v1', file_name: 'aws-only-missing-spec', mapping: 'aws/orders/one' },
    { name: 'orders', version: 'v2', file_name: 'aws-only-missing-spec', mapping: 'aws/orders/two' },
  ] }), apis);
});

test('Azure catalog requires its own list and rejects old nested Azure settings', async t => {
  const { read } = await fixture(t);
  const { azure, azure_apim } = inputs();
  const aws = [{ name: 'orders', version: 'v1', file_name: 'orders', mapping: 'aws/orders' }];
  for (const operation of ['deploy', 'destroy', 'unlock']) {
    await assert.rejects(read({ azure, apigw_definitions: aws }, operation), /azure_apim/);
  }
  await assert.rejects(read({ azure, azure_apim: {} }), /azure_apim/);
  for (const fields of [{ azure: { apim: { path: 'old/nested/path' } } }, { mapping: 'aws/orders' }]) {
    const malformed = [{ ...azure_apim[0], ...fields }, azure_apim[1]];
    await assert.rejects(read({ azure, azure_apim: malformed }), /Unsupported.*azure_apim/);
  }
});

test('rejects ambiguity, attempted shared ownership, missing spec, and unsafe paths before auth', async t => {
  const { read, specs } = await fixture(t);
  const change = mutate => { const cfg = inputs(); mutate(cfg); return cfg; };
  const first = cfg => cfg.azure_apim[0];
  await assert.rejects(read(change(c => c.azure_apim.pop())), /Missing or duplicate/);
  await assert.rejects(read(change(c => c.azure_apim.push(c.azure_apim[0]))), /Duplicate API environment entry/);
  await assert.rejects(read(change(c => { first(c).path = 'Orders/v2/'; })), /Duplicate APIM API path/);
  await assert.rejects(read(change(c => { first(c).api_name = 'retained-old-id'; })), /duplicate APIM API name/);
  await assert.rejects(read(change(c => { first(c).api_management_name = 'platform'; })), /manage the APIM service/);
  await assert.rejects(read(change(c => { c.azure.apim.product_ids = ['platform']; })), /required_product_ids only/);
  await assert.rejects(read(change(c => { first(c).file_name = '../orders'; })), /relative spec stem/);
  await assert.rejects(read(change(c => { first(c).file_name = 'missing'; })), /API file not found/);
  await assert.rejects(read(inputs(), 'deploy', {}, { api_files_dir: '../other' }), /checkout-relative/);
  await assert.rejects(read(change(c => { first(c).content_format = 'openapi+json'; })), /does not match the spec/);
  await fs.symlink(p.join(specs, 'orders.yaml'), p.join(specs, 'orders.json'));
  await assert.rejects(read(inputs()), /used a symlink/);
});
