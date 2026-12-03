const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const root = path.resolve(__dirname, '..');
const action = file => JSON.parse(execFileSync('yq',['-o=json','.',path.join(root,file)],{encoding:'utf8'}));
const locate = action('ci/common/native-artifact/action.yml').runs.steps[0];
const image = action('ci/config/action.yml').runs.steps.find(step=>step.id==='release_image');
const AsyncFunction = Object.getPrototypeOf(async function(){}).constructor;
const execute = (step,env,out) => new AsyncFunction('require','process','core','exec',step.with.script)(
  require,{env:{...env, ACTION_PATH:path.join(env.GITHUB_WORKSPACE,'bp',step === locate ? 'ci/common/native-artifact' : 'ci/config')}},{setOutput:(key,value)=>out[key]=value},{getExecOutput:async(cmd,args)=>({
    stdout:execFileSync(cmd,args,{encoding:'utf8'})})});
function workspace(t,cloud,kind,settings) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'blueprint-built-')));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const source=path.join(dir,'source'), vars=path.join(source,'.cloudopsworks/vars');
  fs.mkdirSync(vars,{recursive:true});
  const blueprintHelper='cd/deploy/common/deployment-inputs.cjs';
  const fixtureHelper=path.join(dir,'bp',blueprintHelper);
  fs.mkdirSync(path.dirname(fixtureHelper),{recursive:true});
  fs.copyFileSync(path.join(root,blueprintHelper),fixtureHelper);
  fs.writeFileSync(path.join(vars,'inputs-global.yaml'),JSON.stringify({cloud_type:kind,cloud,[cloud.toLowerCase()]:settings}));
  fs.writeFileSync(path.join(vars,'inputs-dev.yaml'),'{}');
  return {source,env:{GITHUB_WORKSPACE:dir,SOURCE:source,CLOUD:cloud,KIND:kind,ENVIRONMENT:'dev'}};
}
test('package Web App publishes the selected ZIP instead of an image; inherited config works',async t=>{
  const {source,env}=workspace(t,'AZURE','webapp',{artifact_path:'build/app.zip',webapp:{artifact_mode:'package'}});
  fs.mkdirSync(path.join(source,'build')); fs.writeFileSync(path.join(source,'build/app.zip'),'prebuilt');
  assert.equal(await execute(image,env,{}),false);
  const out={}; await execute(locate,env,out); assert.equal(out.path,path.join(source,'build/app.zip'));
});
test('image Web App and App Platform do not upload a package',async t=>{
  for(const [cloud,type] of [['AZURE','webapp'],['DIGITALOCEAN','appplatform']]){
    const {env}=workspace(t,cloud,type,{webapp:{artifact_mode:'image'}});
    assert.equal(await execute(image,env,{}),true);
    const out={};await execute(locate,env,out);assert.deepEqual(out,{});
  }
});
test('static content selects only the prebuilt directory and refuses links and local credentials',async t=>{
  const {source,env}=workspace(t,'DIGITALOCEAN','static',{artifact_path:'dist'});
  const site=path.join(source,'dist');fs.mkdirSync(site);fs.writeFileSync(path.join(site,'index.html'),'site');
  const out={};await execute(locate,env,out);assert.equal(out.path,site);
  fs.symlinkSync(source,path.join(site,'link')); await assert.rejects(execute(locate,env,{}),/Refusing/);
  fs.unlinkSync(path.join(site,'link'));fs.writeFileSync(path.join(site,'.env'),'private');await assert.rejects(execute(locate,env,{}),/Refusing/);
});

test('CI and downloaded static artifacts both enforce each provider’s document and path rules', async t => {
  for (const cloud of ['AZURE', 'DIGITALOCEAN']) {
    const provider = cloud.toLowerCase();
    const azure = provider === 'azure';
    const settings = azure ? {index_document: 'home.html', error_404_document: '404.html'} : {};
    const {source, env} = workspace(t, cloud, 'static', {artifact_path: 'dist', static: settings});
    const step = action(`cd/deploy/app/${provider}/action.yml`).runs.steps.find(
      item => item.name === 'Verify selected build artifact');
    const RUN = path.join(env.GITHUB_WORKSPACE, 'run');
    const SCRATCH = path.join(env.GITHUB_WORKSPACE, 'tmp');
    const selected = path.join(source, 'dist');
    const downloaded = path.join(SCRATCH, 'build_artifacts');
    for (const dir of [RUN, selected, downloaded]) fs.mkdirSync(dir, {recursive:true});
    fs.writeFileSync(path.join(RUN,'release.yaml'), JSON.stringify({release:{
      artifact_path:downloaded, mode:'static', target:'static',
    }}));
    fs.writeFileSync(path.join(RUN,'inputs.yaml'), JSON.stringify({[provider]:{static:settings}}));
    const sites = [selected, downloaded];
    const checks = [
      () => execute(locate, env, {}),
      () => execute(step, {...env, RUN, SCRATCH, BLUEPRINT:'bp'}, {}),
    ];
    const put = (relative) => {
      for (const site of sites) {
        const file = path.join(site, relative);
        fs.mkdirSync(path.dirname(file), {recursive:true});
        fs.writeFileSync(file, 'contents');
      }
    };
    put('script.js');
    for (const check of checks) await assert.rejects(check(), azure ? /home.html/ : /index.html/);
    put(azure ? 'home.html' : 'index.html');
    if (azure) {
      for (const check of checks) await assert.rejects(check(), /404.html/);
      put('404.html');
    }
    for (const check of checks) await check();
    put('.well-known/security.txt');
    for (const check of checks) {
      if (azure) await check();
      else await assert.rejects(check(), /portable paths without leading-dot components/);
    }
  }
});

test('CI and CD use the same Web App mode and artifact when only the environment is migrated', async t => {
  const {source, env} = workspace(t, 'AZURE', 'webapp', {artifact_path:'old.zip',webapp:{artifact_mode:'image'}});
  const {readInputs, resolveRelease, resolveArtifact} = require('../cd/deploy/common/deployment-inputs.cjs');
  const config = path.join(source, '.cloudopsworks/vars');
  const global = JSON.parse(fs.readFileSync(path.join(config,'inputs-global.yaml')));
  const exec = {getExecOutput: async(cmd,args) => ({stdout:execFileSync(cmd,args,{encoding:'utf8'})})};
  const overlay = value => fs.writeFileSync(path.join(config,'inputs-dev.yaml'), JSON.stringify(value));
  const inputs = () => readInputs(exec,{config,global},'inputs-dev.yaml','azure','deploy',false);
  const release = async () => resolveRelease(env,{global},await inputs(),'azure',false,'webapp','deploy','sample');
  fs.writeFileSync(path.join(source,'new.zip'),'built');
  overlay({artifact_path:'new.zip',webapp:{artifact_mode:'package'}});
  assert.equal(await execute(image,env,{}),false);
  const out = {}; await execute(locate,env,out); assert.equal(out.path,path.join(source,'new.zip'));
  assert.equal((await release()).mode,'package');
  const artifact = async () => resolveArtifact(env,source,source,'azure',{},await inputs(),global,'deploy','package');
  assert.equal(await artifact(),path.join(source,'build_artifacts/new.zip'));
  overlay({artifact_path:null,webapp:{artifact_mode:'package'}});
  await assert.rejects(artifact, /artifact path/);
  await assert.rejects(execute(locate,env,{}), /ZIP or static directory/);
  overlay({webapp:{artifact_mode:false}});
  for (const check of [release,()=>execute(image,env,{}),()=>execute(locate,env,{})]) {
    await assert.rejects(check,/artifact_mode/);
  }
});
