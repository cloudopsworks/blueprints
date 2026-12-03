const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {stageHelmFiles} = require('../../cd/deploy/common/deployment-inputs.cjs');

async function setup(t, preview = false) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'blueprint-bundle-')));
  t.after(() => fs.rm(root, {recursive:true,force:true}));
  const source=path.join(root,'source'), scratch=path.join(root,'scratch');
  const bundle=path.join(source, preview?'.cloudopsworks/vars/preview/values':'.cloudopsworks/values/dev');
  await Promise.all([fs.mkdir(scratch), fs.mkdir(bundle,{recursive:true})]);
  return {source,scratch,bundle};
}

for(const preview of [false,true]) test('stage enabled shallow bundle from '+(preview?'preview':'environment'), async t=>{
  const {source,scratch,bundle}=await setup(t,preview);
  await fs.mkdir(path.join(bundle,'site/nested'),{recursive:true});
  await fs.writeFile(path.join(bundle,'site/app.conf'),'port=9000');
  await fs.writeFile(path.join(bundle,'site/.placeholder'),'');
  await fs.writeFile(path.join(bundle,'site/nested/ignore'),'unused');
  const result=await stageHelmFiles(source,{config_map:{enabled:true,files_path:'not-used'}},
    {config_map:{enabled:true,files_path:'site'}},scratch,'dev',preview);
  assert.deepEqual(await fs.readdir(path.join(result,'site')),['app.conf']);
  assert.equal(await fs.readFile(path.join(result,'site/app.conf'),'utf8'),'port=9000');
});
test('disabled bundle and existing-secret mount need no local files', async t=>{
  const {source,scratch}=await setup(t);
  assert.equal(await stageHelmFiles(source,{secret_files:{enabled:true,existing_secret_name:'app-files'}},
    {secret_files:{mount_point:'/new-mount'}},scratch,'other',false),null);
});
test('files_path cannot escape; sealed folder and file symlinks cannot leak host files',async t=>{
  const {source,scratch,bundle}=await setup(t);
  const stage=files_path=>stageHelmFiles(source,{},{config_map:{enabled:true,files_path}},scratch,'dev',false);
  await assert.rejects(stage('../other'),/relative/);
  await fs.rm(path.join(scratch,'kubernetes-values'),{recursive:true});
  await fs.symlink(scratch,path.join(bundle,'alias'));
  await assert.rejects(stage('alias'),/symlink/);
  await fs.rm(path.join(scratch,'kubernetes-values'),{recursive:true});
  await fs.mkdir(path.join(bundle,'site'));
  await fs.symlink(path.join(__dirname,'helm-bundles.test.cjs'),path.join(bundle,'site','host'));
  await assert.rejects(stage('site'),/symlink/);
});

test('only the Kubernetes deploy plan receives classic template variables', async () => {
  for (const stage of ['app', 'preview']) for (const cloud of ['azure', 'digitalocean']) {
    const yaml = await fs.readFile(path.join(__dirname, '../../cd/deploy', stage, cloud, 'action.yml'), 'utf8');
    const steps = yaml.split(/^    - name: /m).slice(1);
    const receivers = steps.filter(step => step.includes('TF_VAR_secret_file_variables'));
    assert.equal(receivers.length, 1);
    assert.match(receivers[0], /^Terragrunt Plan\n/);
    assert.ok(receivers[0].includes("steps.configure.outputs.target == 'kubernetes' && steps.configure.outputs.operation == 'deploy' && inputs.secret_file_variables || '{}'"));
  }
});
