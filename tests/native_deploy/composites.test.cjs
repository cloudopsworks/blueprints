const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const AsyncFunction = Object.getPrototypeOf(async function(){}).constructor;
const blueprint = path.resolve(__dirname, '../..');
const image = 'registry.example.com/owner/sample@sha256:' + '1'.repeat(64);
const deployments = [
  ['azure', 'app', 'containerapp'], ['azure','app','webapp'], ['azure','app','function'],
  ['azure','app','static'], ['azure','app','kubernetes'], ['azure','api','apim'],
  ['digitalocean','app','appplatform'], ['digitalocean','app','static'], ['digitalocean','app','kubernetes'],
  ['azure','preview','containerapp'], ['digitalocean','preview','appplatform']
];
async function main() {
  let checked = 0, refused = 0;
  for (const [cloud, stage, kind] of deployments) {
    for (const action of stage === 'preview' ? ['deploy','destroy','fork'] : ['deploy','destroy','unlock']) {
      const run = await fs.mkdtemp(path.join(os.tmpdir(), 'verify-cowk-native-'));
      const dir = await fs.realpath(run);
      try {
        const target = stage === 'preview' ? 'kubernetes' : kind;
        const folder = path.join(dir,'bp/cd/deploy/common');
        const vars = path.join(dir,'source/.cloudopsworks/vars');
        await fs.mkdir(folder,{recursive:true});
        await fs.mkdir(path.join(dir,'bp/terraform',cloud,target),{recursive:true});
        await fs.mkdir(path.join(dir,'bp/kubernetes/helm/charts'),{recursive:true});
        await fs.mkdir(path.join(vars,'preview'),{recursive:true});
        await fs.mkdir(path.join(vars,'helm'),{recursive:true});
        await fs.mkdir(path.join(dir,'temp'),{recursive:true});
        await fs.copyFile(path.join(blueprint,'cd/deploy/common/deployment-inputs.cjs'),path.join(folder,'deployment-inputs.cjs'));
        await fs.writeFile(path.join(dir,'source/README.yaml'), '{}');
        const data = {cloud,cloud_type:kind,namespace:'app',cluster_name:'cluster',preview:{enabled:true,domain:'previews.example.com'},
          [cloud]:{artifact_path:kind === 'static'?'build/site':'build/application.zip',apim:{openapi_path:'README.yaml'}}};
        await fs.writeFile(path.join(vars,'inputs-global.yaml'),JSON.stringify(data));
        const settings = {helm_values_overrides:{'ingress.enabled':false}};
        await fs.writeFile(path.join(vars,'inputs-dev.yaml'),JSON.stringify(settings));
        await fs.writeFile(path.join(vars,'preview/inputs.yaml'),JSON.stringify(settings));
        await fs.writeFile(path.join(vars,'preview/values.yaml'), '{}');
        await fs.writeFile(path.join(vars,'helm/values-dev.yaml'), '{}');
        const file = path.join(blueprint,'cd/deploy',stage,cloud,'action.yml');
        const manifest = JSON.parse(cp.execFileSync('yq',['-o=json','.',file],{encoding:'utf8'}));
        const steps = manifest.runs.steps;
        assert.ok(!steps.some(s => s.shell || s.run));
        const cfg = steps.find(s => s.id === 'configure');
        const uuid = '11111111-abcd-abcd-abcd-000000000000';
        const env = { GITHUB_WORKSPACE:dir, RUNNER_TEMP:path.join(dir,'temp'), GITHUB_REPOSITORY_ID:'101',
          TG_TF_PATH:'tofu', DEPLOY_SOURCE:'source', DEPLOY_BLUEPRINT:'bp', DEPLOY_RELEASE:'sample',
          DEPLOY_VERSION:'1.2.3', DEPLOY_ENVIRONMENT:'dev', DEPLOY_NAME:'develop/dev', DEPLOY_TARGET:kind,
          DEPLOY_DESTROY:String(action==='destroy'), DEPLOY_UNLOCK:String(action==='unlock'),
          DEPLOY_LOCK:action==='unlock'?uuid:'', DEPLOY_IMAGE:image, DEPLOY_PR:'pr5',
          AZURE_CLIENT_ID:uuid, AZURE_TENANT_ID:uuid, AZURE_SUBSCRIPTION_ID:uuid, AZURE_RG:'group',
          STATE_ACCESS_KEY_ID:'scoped', STATE_SECRET_ACCESS_KEY:'scoped', DIGITALOCEAN_TOKEN:'scoped',
          SPACES_ACCESS_KEY_ID:'object', SPACES_SECRET_ACCESS_KEY:'object',
          DEPLOY_STATE:cloud==='azure'?'azurerm:\n  resource_group_name: group\n  storage_account_name: examplestate\n  container_name: tfstate\n':
            '{"type":"spaces","region":"nyc3","bucket":"examplestate"}'
        };
        const results = {};
        const core = { setOutput:(key,value) => results[key]=value };
        const expr = context => new AsyncFunction('exec','core','context','require','process',cfg.with.script)(
          {getExecOutput:async(cmd,args) => ({stdout:cp.execFileSync(cmd,args,{encoding:'utf8'})})},core,context,require,{env}
        );
        const context = stage === 'preview' ? {eventName:'pull_request',payload:{number:5,action:action==='destroy'?'closed':'opened',
          pull_request:{head:{repo:{id:action==='fork'?999:101}},base:{repo:{id:101}}}}} : {eventName:action === 'deploy'?'push':'workflow_dispatch'};
        if (action === 'fork') {
          await assert.rejects(() => expr(context), /same-repository/);
          refused++;
          continue;
        }
        await expr(context);
        const staged = path.join(dir,'bp/terraform',cloud,target);
        assert.equal(results.directory, staged);
        const read = async name => JSON.parse(await fs.readFile(path.join(staged,name),'utf8'));
        assert.equal((await read('inputs.yaml')).cloud, cloud);
        const { release } = await read('release.yaml');
        assert.equal(release.name, stage === 'preview' ? 'sample-pr5' : 'sample');
        assert.equal(release.operation, action);
        assert.equal(release.stage, stage === 'preview' ? 'preview' : 'release');
        assert.equal(release.deployment_name, 'develop/dev');
        if (action === 'deploy' && target === 'static') assert.equal(release.artifact_path,path.join(results.scratch,'build_artifacts'));
        if (action === 'deploy' && ['webapp','function'].includes(target)) {
          assert.equal(release.artifact_path,path.join(results.scratch,'build_artifacts','application.zip'));
        }
        if (action !== 'deploy') assert.equal(release.artifact_path,'');
        if (action === 'deploy' && target === 'kubernetes') {
          const helm = await read('helm-values.yaml');
          assert.strictEqual(helm.ingress.enabled,false);
          if (stage === 'preview') assert.equal(helm.ingress.rules[0].host,'sample-pr5.previews.example.com');
        }
        const mock = async (step, more={}) => {
          const calls=[];
          const proc = {env:{RUN:staged,OPERATION:action,LOCK_ID:uuid,...more}};
          await new AsyncFunction('exec','core','context','require','process',step.with.script)({
            exec:async(cmd,args,opts)=>{
              assert.equal(cmd,'terragrunt');
              assert.ok(opts.silent && opts.cwd===staged);
              calls.push(args.slice(4));
              if (args[4]==='plan') await fs.writeFile(path.join(staged,'plan.tfplan'),'synthetic plan');
            }
          },core,context,require,proc);
          return calls;
        };
        if (action === 'unlock') {
          const step = steps.find(s=>s.name==='Terragrunt Force Unlock');
          assert.deepEqual(await mock(step),[['init','-input=false'],['force-unlock','-force',uuid]]);
        } else {
          const planned = await mock(steps.find(s=>s.id==='plan'));
          assert.equal(planned[1].includes('-destroy'),action==='destroy');
          const apply = steps.find(s=>s.name==='Terragrunt Apply');
          const [applied] = await mock(apply,{PLAN_DIGEST:results.digest});
          assert.equal(applied.at(-1),path.join(staged,'plan.tfplan'));
          await assert.rejects(() => mock(apply,{PLAN_DIGEST:'incorrect'}),/plan changed/);
        }
        checked++;
      } finally {
        await fs.rm(dir,{recursive:true,force:true});
      }
    }
  }
  console.log(checked+' staging/plan/apply/unlock fixtures; '+refused+' fork fixtures refused');
}
main().catch(e=>{console.error(e);process.exitCode=1;});
