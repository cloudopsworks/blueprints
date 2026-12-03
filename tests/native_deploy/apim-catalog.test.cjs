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
  { name: 'orders', version: 'v1', file_name: 'orders', azure: { apim: { path: 'orders/v1', policy_xml: '<policies/>' } } },
  { name: 'orders', version: 'v2', file_name: 'nested/orders-v2', azure: { apim: { path: 'orders/v2', api_name: 'retained-old-id' } } },
];
const inputs = () => ({ azure: { apim: structuredClone(globalDefaults) }, apigw_definitions: structuredClone(definitions) });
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

test('shared AWS/Azure catalog selects each API version and reads specs from the configured folder', async t => {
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
  legacyFixture.apigw_definitions = definitions.map(({ azure, ...aws }) => aws);
  assert.equal(await read(legacyFixture), null);
  delete legacyFixture.azure.apim.openapi_path;
  assert.equal(await read(legacyFixture, 'destroy'), null);
  assert.equal(await read(legacyFixture, 'unlock'), null);
  const mixed = inputs();
  mixed.azure.apim.openapi_path = 'specs/orders.yaml';
  await assert.rejects(read(mixed), /Do not mix legacy/);
});

test('existing AWS-shaped entries reuse the shared mapping or the catalog identity by default', async t => {
  const { read } = await fixture(t);
  const overlay = inputs();
  const [first, second] = overlay.apigw_definitions;
  first.mapping = 'example/orders/one';
  first.azure.apim = { display_name: 'Orders first edition' };
  delete second.azure;
  const apis = await read(overlay);
  assert.equal(apis['orders/v1'].settings.path, 'example/orders/one');
  assert.equal(apis['orders/v1'].settings.display_name, 'Orders first edition');
  assert.equal(apis['orders/v2'].settings.path, 'orders/v2');
});

test('rejects ambiguity, attempted shared ownership, missing spec, and unsafe paths before auth', async t => {
  const { read, specs } = await fixture(t);
  const change = mutate => { const cfg = inputs(); mutate(cfg); return cfg; };
  const first = cfg => cfg.apigw_definitions[0];
  await assert.rejects(read(change(c => c.apigw_definitions.pop())), /Missing or duplicate/);
  await assert.rejects(read(change(c => c.apigw_definitions.push(c.apigw_definitions[0]))), /Duplicate API environment entry/);
  await assert.rejects(read(change(c => { first(c).azure.apim.path = 'Orders/v2/'; })), /Duplicate APIM API path/);
  await assert.rejects(read(change(c => { first(c).azure.apim.api_name = 'retained-old-id'; })), /duplicate APIM API name/);
  await assert.rejects(read(change(c => { first(c).azure.apim.api_management_name = 'platform'; })), /manage the APIM service/);
  await assert.rejects(read(change(c => { c.azure.apim.product_ids = ['platform']; })), /required_product_ids only/);
  await assert.rejects(read(change(c => { first(c).file_name = '../orders'; })), /relative spec stem/);
  await assert.rejects(read(change(c => { first(c).file_name = 'missing'; })), /API file not found/);
  await assert.rejects(read(inputs(), 'deploy', {}, { api_files_dir: '../other' }), /checkout-relative/);
  await assert.rejects(read(change(c => { first(c).azure.apim.content_format = 'openapi+json'; })), /does not match the spec/);
  await fs.symlink(p.join(specs, 'orders.yaml'), p.join(specs, 'orders.json'));
  await assert.rejects(read(inputs()), /used a symlink/);
});
