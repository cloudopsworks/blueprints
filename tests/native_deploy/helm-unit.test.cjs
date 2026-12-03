const assert = require('node:assert/strict');
const {execFileSync, spawnSync} = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {readInputs} = require('../../cd/deploy/common/deployment-inputs.cjs');

const available = spawnSync('terragrunt', ['--version']).status === 0;
for (const cloud of ['azure', 'digitalocean']) {
  test(cloud + ': nested Kubernetes settings preserve inherited secret filters', {skip: !available}, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'render-helm-unit-'));
    t.after(() => fs.rm(root, {recursive: true, force: true}));
    const unit = path.join(root, 'kubernetes');
    await fs.mkdir(unit);
    await fs.copyFile(path.join(__dirname, '../../terraform', cloud, 'kubernetes/terragrunt.hcl'), path.join(unit, 'terragrunt.hcl'));
    await fs.writeFile(path.join(root, 'root.hcl'), '# No backend or credentials for render-only test.\n');
    await fs.writeFile(path.join(unit, 'release.yaml'), JSON.stringify({release: {
      name: 'example', version: '1', namespace: 'app', stage: 'release', operation: 'deploy', cluster_name: 'test', chart: './chart'
    }}));
    const render = async (config, common = {}) => {
      await fs.writeFile(path.join(unit, 'inputs.yaml'), JSON.stringify({...common, [cloud]: config}));
      execFileSync('terragrunt', ['--non-interactive', 'render', '--json', '--write'], {cwd:unit, stdio:'pipe'});
      const {inputs} = JSON.parse(await fs.readFile(path.join(unit, 'terragrunt.rendered.json')));
      return inputs.settings;
    };
    const prefixes = ['apps/dev.v1/'];
    const mixed = await render({secrets_path_filter: prefixes, kubernetes: {secrets: {existing_secret_name:'alternate'}}});
    assert.deepEqual(mixed.secrets.secrets_path_filter, prefixes); // The module must still reject this non-ESO filter.
    const merged = await render({secrets_path_filter: prefixes, external_secrets: {enabled:true, store_name:'shared'},
      kubernetes: {secrets:{external_secrets:{on_change:true}}}});
    assert.deepEqual(merged.secrets.secrets_path_filter, prefixes);
    assert.deepEqual(merged.secrets.external_secrets, {enabled:true, store_name:'shared', on_change:true});
    // Exercise the same YAML reader as the composite before rendering the real
    // Terragrunt unit. A supported flat setting remains an inherited default
    // when an existing nested input takes precedence.
    const config = await fs.realpath(root);
    const defaults = {cloud, cloud_type:'webapp', [cloud]:{kubernetes:{secrets:{
      external_secrets:{enabled:true, create_store:false, store_name:'default', data:[{remote_key:'prod',secret_key:'PASSWORD'}]},
      secrets_path_filter:['old-prefix']
    }}}};
    const external = {store_name:'preview', data:[{remote_key:'sandbox',secret_key:'PASSWORD'}]};
    await fs.writeFile(path.join(config,'inputs-global.yaml'),JSON.stringify(defaults));
    await fs.writeFile(path.join(config,'preview.yaml'),JSON.stringify({[cloud]:{external_secrets:external,secrets_path_filter:[]}}));
    const exec = {getExecOutput: async(cmd,args) => ({stdout:execFileSync(cmd,args,{encoding:'utf8'})})};
    const projected = await readInputs(exec,{config,global:defaults},'preview.yaml',cloud,'deploy',true);
    const preview = await render(projected[cloud]);
    assert.deepEqual(preview.secrets, await render({external_secrets:external,secrets_path_filter:[],
      kubernetes:defaults[cloud].kubernetes}).then(effective => effective.secrets));
    assert.deepEqual(preview.secrets.secrets_path_filter,['old-prefix']);
    assert.equal(preview.secrets.external_secrets.store_name,'default');
    assert.deepEqual(preview.secrets.external_secrets.data,[{remote_key:'prod',secret_key:'PASSWORD'}]);
    // When both files use the direct layout, ordinary environment overrides work.
    const direct = {...defaults,[cloud]:defaults[cloud].kubernetes.secrets};
    await fs.writeFile(path.join(config,'inputs-global.yaml'),JSON.stringify(direct));
    const directInput = await readInputs(exec,{config,global:direct},'preview.yaml',cloud,'deploy',true);
    const directPreview = await render(directInput[cloud]);
    assert.deepEqual(directPreview.secrets.secrets_path_filter,[]);
    assert.deepEqual(directPreview.secrets.external_secrets,{enabled:true,create_store:false,...external});
    const shared = await render({kubernetes:{
      secret_files:{mount_point:'/new'}, config_map:{mount_point:'/config'}
    }}, {secret_files:{enabled:true,existing_secret_name:'preowned'}, config_map:{enabled:true,files_path:'selected'}});
    assert.deepEqual(shared.secret_files, {mount_point:'/new',enabled:true,existing_secret_name:'preowned'});
    assert.deepEqual(shared.config_map, {mount_point:'/config',enabled:true,files_path:'selected'});
  });
}
