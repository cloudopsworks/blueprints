const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const { workloadInputs, readInputs, resolveRelease } = require('../../cd/deploy/common/deployment-inputs.cjs');

async function kubeInputs(t, provider, global, overlay) {
  const config = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'kube-layout-')));
  t.after(() => fs.rm(config,{recursive:true,force:true}));
  await fs.writeFile(path.join(config,'inputs-global.yaml'),JSON.stringify(global));
  await fs.writeFile(path.join(config,'inputs-dev.yaml'),JSON.stringify(overlay));
  const exec = {getExecOutput: async (cmd,args) => ({stdout:execFileSync(cmd,args,{encoding:'utf8'})})};
  return readInputs(exec,{config,global},'inputs-dev.yaml',provider,'destroy',false);
}

for (const [provider, targets] of Object.entries({
  azure: ['containerapp', 'webapp', 'function', 'static'],
  digitalocean: ['appplatform', 'static'],
})) {
  for (const target of targets) test(provider + '/' + target + ': new and old layers select the same settings', () => {
    const defaults = {resource_group:'shared', config:{keep:1, change:1}, list:[1,2]};
    const overrides = {resource_group:'stage', config:{change:0}, list:[], enabled:false};
    const legacy = value => ({[provider]:{[target]:value}});
    const current = value => ({[target]:value});
    for (const base of [current(defaults),legacy(defaults)]) for (const env of [current(overrides),legacy(overrides)]) {
      assert.deepEqual(workloadInputs(provider,target,base,env).settings,
        {resource_group:'stage', config:{keep:1,change:0}, list:[],enabled:false});
    }
    assert.throws(()=>workloadInputs(provider,target,{}, {...legacy(defaults),...current(overrides)}), /mix/i);
    assert.throws(()=>workloadInputs(provider,target,{}, {[target]:[]}), /mapping/);
    assert.equal(workloadInputs(provider,target,{[provider]:{artifact_path:'old.zip'}},{artifact_path:'new.zip'}).artifact_path,'new.zip');
    assert.equal(workloadInputs(provider,target,{artifact_path:'old.zip'},{[provider]:{artifact_path:'new.zip'}}).artifact_path,'new.zip');
  });
  test(provider + ': legacy resource selectors still take precedence over flat fallbacks', async t => {
    const global = {cloud_type:'kubernetes', namespace:'shared', [provider]: {
      cluster_name:'global-flat', cluster_id:'global-flat-id', resource_group:'global-flat-rg',
      kubernetes:{cluster_name:'production',cluster_id:'production-id',resource_group:'production-rg',namespace:'production-ns',secrets:null},
    }};
    const overlay = {namespace:'environment', [provider]: {
      cluster_name:'preview', cluster_id:'preview-id', resource_group:'preview-rg', namespace:'preview-ns',
    }};
    const inputs = await kubeInputs(t,provider,global,overlay);
    const result = resolveRelease({}, {global}, inputs, provider, false, 'kubernetes', 'destroy','app');
    assert.equal(result.cluster,'production');
    assert.equal(result.clusterId,'production-id');
    assert.equal(result.resourceGroup,'production-rg');
    assert.equal(result.namespace,'production-ns');
    assert.equal(result.settings.secrets,null);
  });
  test(provider + ': standalone flat Kubernetes values merge and do not select the other cloud', async t => {
    const otherCloud = provider === 'azure' ? 'digitalocean' : 'azure';
    const global = {cloud_type:'kubernetes', namespace:'default', [otherCloud]:{cluster_name:'wrong',kubernetes:{}},
      [provider]:{cluster_name:'old',resource_group:'old-rg',chart:'app',external_secrets:{enabled:true}}};
    const overlay = {[provider]:{cluster_name:'new',resource_group:'new-rg',namespace:'ignored-when-root-is-set',
      external_secrets:{store_name:'workload'},chart_version:'1.0.0',secrets:null}};
    const inputs = await kubeInputs(t,provider,global,overlay);
    const result = resolveRelease({}, {global}, inputs, provider, false, 'kubernetes', 'destroy','app');
    assert.equal(result.cluster,'new');
    assert.equal(result.clusterId,'new');
    assert.equal(result.resourceGroup,'new-rg');
    assert.equal(result.namespace,'default');
    assert.equal(result.settings.chart,'app');
    assert.equal(result.settings.chart_version,'1.0.0');
    assert.deepEqual(inputs[provider].external_secrets,{enabled:true,store_name:'workload'});
  });
}

test('DOKS keeps explicit cluster IDs ahead of name fallbacks on legacy and flat layouts', async t => {
  const provider = 'digitalocean';
  const overlay = {[provider]:{cluster_name:'stage'}};
  for (const [fields,expectedName] of [
    [{kubernetes:{cluster_id:'fixed-id', cluster_name:'production'}},'production'],
    [{kubernetes:{cluster_id:'fixed-id'}},'stage'],
    [{cluster_id:'fixed-id'},'stage'],
  ]) {
    const global = {cloud_type:'kubernetes',namespace:'app',[provider]:fields};
    const inputs = await kubeInputs(t,provider,global,overlay);
    const result = resolveRelease({}, {global}, inputs, provider, false, 'kubernetes', 'destroy','app');
    assert.equal(result.cluster,expectedName);
    assert.equal(result.clusterId,'fixed-id');
  }
});

test('App Platform keeps the selected project for both input layouts and every operation', () => {
  const env = {DEPLOY_IMAGE:'registry.example.com/org/app@sha256:'+'a'.repeat(64)};
  for (const appplatform of [{project_name:'payments'}, {project_id:'11111111-abcd-abcd-abcd-000000000000'}, {}]) {
    for (const overlay of [{appplatform}, {digitalocean:{appplatform}}]) {
      const {settings} = workloadInputs('digitalocean','appplatform',{},overlay);
      for (const operation of ['deploy','destroy','unlock']) {
        const release = resolveRelease(env,{global:{}},{digitalocean:{appplatform:settings}},
          'digitalocean',false,'appplatform',operation,'app');
        assert.deepEqual(release.settings,appplatform);
      }
      assert.throws(() => resolveRelease({}, {global:{}}, {digitalocean:{appplatform:settings}},
        'digitalocean',false,'appplatform','deploy','app'), /A published digest is required/);
    }
  }
});
