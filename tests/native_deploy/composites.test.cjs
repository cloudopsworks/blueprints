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
async function checkApiPlanOwnership() {
  const file = path.join(blueprint,'cd/deploy/api/azure/action.yml');
  const manifest = JSON.parse(cp.execFileSync('yq',['-o=json','.',file],{encoding:'utf8'}));
  const step = manifest.runs.steps.find(s=>s.name==='Summarize Terragrunt Plan');
  const apply = manifest.runs.steps.find(s=>s.name==='Terragrunt Apply');
  assert.ok(manifest.runs.steps.indexOf(step)<manifest.runs.steps.indexOf(apply));
  assert.equal(step.if,apply.if);
  const summary = {
    addHeading(heading) {this.heading=heading;return this;},
    addList(items) {this.items=items;return this;},
    async write() {}
  };
  const cwd = '/test/azure/apim';
  const review = (resource_changes, extra={}, env={}) => new AsyncFunction('exec','core','require','process',step.with.script)({
    getExecOutput:async(cmd,args,opts)=>{
      assert.equal(cmd,'terragrunt');
      assert.deepEqual(args.slice(4),['show','-json',path.join(cwd,'plan.tfplan')]);
      assert.deepEqual(opts,{cwd,silent:true});
      return {stdout:JSON.stringify({format_version:'1.2',resource_changes,...extra})};
    }
  },{summary},require,{env:{RUN:cwd,...env}});

  const change = (suffix,actions,mode='managed', prefix='') => ({
    type:'azurerm_api_management_'+suffix,
    address:prefix+'azurerm_api_management_'+suffix+'.this'+(suffix==='api_policy'?'[0]':''),
    mode,change:{actions}
  });
  await review([change('api',['create']),change('api_policy',['update']),change('product',['read'],'data'),
    change('product_api',['forget'])]);
  assert.deepEqual(summary.items,['create: 1','update: 1','read: 1','forget: 1']);
  await review([change('api',['delete']),change('api_policy',['delete']),change('product_api',['no-op'])]);
  await review([change('api',['delete','create']),change('api_policy',['create','delete'])]);
  for (const actions of [['create'],['update'],['delete'],['delete','create'],['create','delete']]) {
    await assert.rejects(() => review([change('api',['delete']),change('product_api',actions)]),
      /Run the normal Azure API state handoff before destroy/);
  }
  for (const [suffix,actions] of [['policy',['update']],['product',['delete']],['named_value',['create']]]) {
    await assert.rejects(() => review([change(suffix,actions)]), /Only the application API and its API-scoped policy may change/);
  }
  await assert.rejects(() => review([{...change('product',['no-op']),previous_address:'module.old.product'}]),
    /exceeds application ownership/);
  await assert.rejects(() => review([change('product',['delete'],'data')]), /exceeds application ownership/);
  await assert.rejects(() => review([change('api',['delete+create'])]), /Unrecognized Azure API plan change/);
  await assert.rejects(() => review([],{complete:false}), /incomplete or unsupported Azure API plan/);
  const catalog = {APIM_CATALOG_KEYS:'["orders/v1","status/v2"]',OPERATION:'deploy'};
  const orders = 'module.apis["orders/v1"].';
  const status = 'module.apis["status/v2"].';
  const oldApi = change('api',['delete']);
  const ordersApi = change('api',['create'],'managed',orders);
  const ordersDelete = change('api',['delete'],'managed',orders);
  await review([ordersApi,change('api_policy',['update'],'managed',status),
    change('product',['read'],'data',status)], {}, catalog);
  await review([ordersDelete,change('api_policy',['delete'],'managed',status)], {}, {...catalog,OPERATION:'destroy'});
  await assert.rejects(() => review([ordersDelete], {}, catalog), /would delete or replace an existing API/);
  await assert.rejects(() => review([oldApi,ordersApi], {}, catalog), /reviewed state handoff/);
  await assert.rejects(() => review([oldApi], {}, {...catalog,OPERATION:'destroy'}), /reviewed state handoff/);
  await assert.rejects(() => review([ordersDelete]), /reviewed state handoff/);
  await assert.rejects(() => review([change('api',['delete'],'managed','module.foreign.')], {}, {...catalog,OPERATION:'destroy'}), /reviewed state handoff/);
  await assert.rejects(() => review([{...ordersApi, previous_address:oldApi.address}], {}, catalog), /reviewed state handoff/);
  await assert.rejects(() => review([change('product_api',['forget'])], {}, catalog), /state handoff/);
}

async function main() {
  await checkApiPlanOwnership();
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
        const data = {cloud,cloud_type:stage==='api'?'webapp':kind,namespace:'app',cluster_name:'cluster',
          preview:{enabled:true,domain:'previews.example.com'}, [cloud]:{artifact_path:kind === 'static'?'build/site':'build/application.zip'}};
        if (stage === 'api') data.apis = {enabled:true};
        const globalFile = path.join(vars,'inputs-global.yaml');
        const saveGlobal = (config) => fs.writeFile(globalFile,JSON.stringify(config));
        await saveGlobal(data);
        const settings = {helm_values_overrides:{'ingress.enabled':false}, azure:{apim:{openapi_path:'ignored-from-app-overlay.yaml'}}};
        const appPlatform = stage === 'app' && cloud === 'digitalocean' && target === 'appplatform';
        if (appPlatform) settings.appplatform = {project_name:'payments'};
        if (stage === 'api') {
          await fs.mkdir(path.join(vars,'apigw'));
          await fs.writeFile(path.join(vars,'apigw/apis-dev.yaml'),JSON.stringify({azure:{apim:{openapi_path:'README.yaml'}}}));
        }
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
        const pr = { id:505,number:5,state:action==='destroy'?'closed':'open',
          closed_at:action==='destroy'?'2026-11-01T01:00:00Z':null,
          head:{repo:{id:action==='fork'?999:101},sha:'a'.repeat(40)},base:{repo:{id:101},ref:'develop'} };
        const context = stage === 'preview' ? {eventName:'pull_request',repo:{owner:'owner',repo:'app'},
          payload:{number:5,action:action==='destroy'?'closed':'opened',pull_request:pr}}
          : {eventName:action === 'deploy'?'push':'workflow_dispatch'};
        const githubFor = (current) => ({rest:{pulls:{async get(query) {
          assert.deepEqual(query,{owner:'owner',repo:'app',pull_number:5});
          if (current instanceof Error) throw current;
          return {data:current};
        }}}});
        if (stage === 'preview') {
          const [gate] = steps;
          assert.equal(gate.id,'lifecycle');
          assert.equal(gate.with['github-token'],'${{ inputs.token }}');
          const check = current => new AsyncFunction('core','context','require','process','github',gate.with.script)(
            core,context,require,{env},githubFor(current));
          if (action === 'fork') {
            await assert.rejects(() => check(pr), /same-repository/);
            refused++;
            continue;
          }
          await assert.rejects(() => check({...pr,id:999}), /identity no longer matches/);
          await assert.rejects(() => check({...pr,head:{...pr.head,repo:{id:999}}}), /identity no longer matches/);
          await assert.rejects(() => check(Object.assign(new Error('Secret API headers'),{status:403})), {
            message:'Could not verify the current pull request (HTTP 403); refusing preview changes'
          });
          await assert.rejects(() => check(new Error('Network unavailable')), {
            message:'Could not verify the current pull request; refusing preview changes'
          });
          if (action === 'destroy') {
            await assert.rejects(() => check({...pr,state:'open',closed_at:null}), /Stale preview destroy/);
            await assert.rejects(() => check({...pr,closed_at:'2026-11-01T02:00:00Z'}), /Stale preview destroy/);
          } else {
            await assert.rejects(() => check({...pr,state:'closed'}), /Stale preview deploy/);
            await assert.rejects(() => check({...pr,head:{...pr.head,sha:'b'.repeat(40)}}), /Stale preview deploy/);
            await assert.rejects(() => check({...pr,base:{...pr.base,ref:'main'}}), /Stale preview deploy/);
          }
          await check(pr);
          assert.equal(results.helper,path.join(folder,'deployment-inputs.cjs'));
        }
        if (stage === 'api') {
          await saveGlobal({...data, cloud_type:'apim'});
          await assert.rejects(() => expr(context), /APIM is managed separately/);
          await saveGlobal({...data, apis:{enabled:false}});
          await assert.rejects(() => expr(context), /API deployment is not enabled/);
          await saveGlobal(data);
          if (action === 'deploy') {
            const overlay = path.join(vars,'apigw/apis-dev.yaml');
            await fs.writeFile(overlay,JSON.stringify({azure:{apim:{}}}));
            await assert.rejects(() => expr(context), /azure_apim/);
            const api = {openapi_path:'README.yaml', policy_xml:'<policies><inbound><base /></inbound></policies>',
              required_product_ids:['shared-product']};
            for (const setting of [{sku_name:'Developer_1'}, {global_policy_xml:'<policies/>'}, {product_ids:['shared-product']}]) {
              await fs.writeFile(overlay,JSON.stringify({azure:{apim:{...api,...setting}}}));
              await assert.rejects(() => expr(context), err =>
                err.message.startsWith('Unsupported azure.apim settings: ' + Object.keys(setting)[0]) &&
                err.message.includes('separate terragrunt-project-template IaC') &&
                (!Object.hasOwn(setting, 'product_ids') || err.message.includes('Use required_product_ids only to check')));
            }
            await fs.writeFile(overlay,JSON.stringify({azure:{apim:api}}));
          }
        }
        await expr(context);
        const staged = path.join(dir,'bp/terraform',cloud,target);
        assert.equal(results.directory, staged);
        const read = async name => JSON.parse(await fs.readFile(path.join(staged,name),'utf8'));
        assert.equal((await read('inputs.yaml')).cloud, cloud);
        if (appPlatform && action !== 'unlock') {
          assert.deepEqual((await read('inputs.yaml')).digitalocean.appplatform, {project_name:'payments'});
        }
        if (stage === 'api') assert.equal((await read('inputs.yaml')).azure.apim.openapi_path,'README.yaml');
        const { release } = await read('release.yaml');
        assert.equal(release.name, stage === 'preview' ? 'sample-pr5' : 'sample');
        assert.equal(release.operation, action);
        assert.equal(release.stage, stage === 'preview' ? 'preview' : 'release');
        assert.equal(release.deployment_name, 'develop/dev');
        if (stage === 'api') {
          assert.equal(release.target,'apim');
          assert.equal(release.mode,'openapi');
          if (action === 'deploy') {
            assert.equal(release.artifact_path,path.join(dir,'source/README.yaml'));
            const api = (await read('inputs.yaml')).azure.apim;
            assert.match(api.policy_xml, /<inbound><base \/><\/inbound>/);
            assert.deepEqual(api.required_product_ids,['shared-product']);
            assert.equal(Object.hasOwn(api,'product_ids'),false);
          }
          const entries = [
            {name:'orders',version:'v1',file_name:'orders',subscription_required:false,required_product_ids:[]},
            {name:'status',version:'v2',file_name:'status',path:'health'},
          ];
          const service = {resource_group:'deploy-rg',api_management_name:'shared-apim',
            service_url:'https://api.example.com',subscription_required:true,
            required_product_ids:['shared-product'],policy_xml:'<policies/>'};
          const inventory = entries.map(({name,version})=>({name,version}));
          await fs.writeFile(path.join(vars,'apigw/apis-global.yaml'),JSON.stringify({apis:inventory}));
          await fs.writeFile(path.join(vars,'apigw/apis-dev.yaml'),JSON.stringify({
            azure:service,
            apigw_definitions:[{...inventory[0],file_name:'aws-only',mapping:'aws-orders'}],
            azure_apim:entries,
          }));
          await saveGlobal({...data,api_files_dir:'openapis',azure:{
            ...data.azure, resource_group:'application-rg', cluster_name:'app-aks', webapp:{name:'app-web'},
          }});
          if (action === 'deploy') {
            const documents = path.join(dir,'source/openapis');
            await fs.mkdir(documents);
            for (const {name,version} of entries) {
              await fs.writeFile(path.join(documents,name+'.json'),JSON.stringify({openapi:'3.0.1',info:{title:name,version},paths:{}}));
            }
          }
          await expr(context);
          const catalog = (await read('release.yaml')).release;
          assert.deepEqual(Object.keys(catalog.apis),['orders/v1','status/v2']);
          assert.deepEqual(JSON.parse(results.catalog_keys),Object.keys(catalog.apis));
          assert.deepEqual(catalog.azure_configuration,service);
          for (const entry of entries) {
            const key = entry.name + '/' + entry.version;
            const expected = {...entry,path:entry.path || key};
            if (action==='deploy') expected.content_format = 'openapi+json';
            assert.deepEqual(catalog.apis[key].apim_definition,expected);
          }
          assert.equal(catalog.apis['orders/v1'].artifact.destroy,action!=='deploy');
          assert.equal(catalog.apis['orders/v1'].artifact.openapi_path,
            action==='deploy' ? path.join(dir,'source/openapis/orders.json') : undefined);
        }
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
        const mock = async (step, more={}, current=pr, calls=[]) => {
          const proc = {env:{...env,RUN:staged,OPERATION:action,LOCK_ID:uuid,PREVIEW_HELPER:results.helper,...more}};
          await new AsyncFunction('exec','core','context','require','process','github',step.with.script)({
            exec:async(cmd,args,opts)=>{
              assert.equal(cmd,'terragrunt');
              assert.ok(opts.silent && opts.cwd===staged);
              calls.push(args.slice(4));
              if (args[4]==='plan') await fs.writeFile(path.join(staged,'plan.tfplan'),'synthetic plan');
            }
          },core,context,require,proc,githubFor(current));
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
          if (stage === 'preview') {
            const changed = {...pr,state:action === 'deploy' ? 'closed' : 'open'};
            const calls=[];
            assert.equal(apply.with['github-token'],'${{ inputs.token }}');
            await assert.rejects(() => mock(apply,{PLAN_DIGEST:results.digest},changed,calls), /Stale preview/);
            await assert.rejects(() => mock(apply,{PLAN_DIGEST:results.digest},new Error('Network unavailable'),calls),
              /Could not verify the current pull request/);
            assert.deepEqual(calls,[]);
          }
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
