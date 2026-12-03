'use strict';

const path = require('node:path');

module.exports = async function resolveDeploymentTarget({core, exec, sourcePath, nativeAzure = true}) {
  const file = path.resolve(sourcePath, '.cloudopsworks/vars/inputs-global.yaml');
  const {stdout} = await exec.getExecOutput('yq', ['-o=json', '.', file], {silent: true});
  const config = JSON.parse(stdout);
  const isMapping = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  if (!isMapping(config)) throw new Error('Expected a deployment configuration mapping');

  const cloud = config.cloud || 'null';
  const kind = config.cloud_type || 'null';
  if (typeof cloud !== 'string' || typeof kind !== 'string') {
    throw new Error('cloud and cloud_type must be strings');
  }
  const provider = cloud.toUpperCase();
  const selected = kind.toLowerCase();
  // yq's `and true` treats all non-null, non-boolean-false values as enabled.
  const enabled = value => value != null && value !== false;
  const previewEnabled = enabled(config.preview?.enabled);
  const output = (provider, target, container) => {
    core.setOutput('cloud', provider);
    core.setOutput('cloud_type', target);
    core.setOutput('container_enabled', container);
    core.setOutput('has_preview', previewEnabled);
  };
  // Pristine application templates show choices, not a selected provider.
  if (/^[a-zA-Z0-9_-]+(?: *\| *[a-zA-Z0-9_-]+)+$/.test(cloud)) {
    output('NONE', 'none', false);
    return;
  }

  if (provider !== 'DIGITALOCEAN' && !(provider === 'AZURE' && nativeAzure)) {
    // v5.10's Bash step quoted this expression: individual aliases pass through.
    // Keep existing job outputs and image publication decisions on this patch line.
    const target = kind.includes('gke|kubernetes|k8s|eks|aks') ? 'kubernetes' : kind;
    output(provider, target, target.toLowerCase() === 'kubernetes' ||
      (provider === 'GCP' && selected === 'cloudrun') || previewEnabled);
    return;
  }

  if (!/^[a-z0-9_| -]+$/.test(selected)) throw new Error('Invalid cloud_type selector');
  const preview = config.preview || {};
  const apis = config.apis || {};
  if (!isMapping(preview) || !isMapping(apis)) throw new Error('preview and apis must be mappings');
  const azure = {
    aks: 'kubernetes', k8s: 'kubernetes', kubernetes: 'kubernetes',
    webapp: 'webapp', function: 'function', functions: 'function',
    containerapp: 'containerapp', containerapps: 'containerapp', static: 'static',
  };
  const digitalocean = {
    doks: 'kubernetes', k8s: 'kubernetes', kubernetes: 'kubernetes',
    appplatform: 'appplatform', static: 'static',
  };
  const noTarget = ['none', 'null'].includes(selected);
  if (provider === 'AZURE' && selected === 'apim') {
    throw new Error('Azure API Management is managed separately; select an application target and set apis.enabled to deploy APIs to an existing APIM service');
  }
  if (provider === 'DIGITALOCEAN') {
    const unsupported = {
      Functions: ['function', 'functions', 'lambda'],
      'API gateway policies': ['apim', 'apigw', 'apigateway', 'api_gateway', 'api-gateway'],
      'device testing': ['android', 'ios', 'devicefarm', 'device-farm', 'device_farm',
        'firebase-test-lab', 'firebasetestlab', 'flutter', 'fluttermobile', 'mobile', 'xcode', 'androidsdk'],
    };
    for (const [feature, aliases] of Object.entries(unsupported)) {
      if (aliases.includes(selected)) throw new Error(`DigitalOcean ${feature} is unsupported`);
    }
    if (noTarget && ['flutter', 'android', 'xcode', 'device_testing'].some(key => config[key] != null)) {
      throw new Error('DigitalOcean device testing is unsupported');
    }
    if (enabled(apis.enabled)) throw new Error('DigitalOcean API gateway policies are unsupported (apis.enabled)');
  }

  const flags = {blue_green: 'blue/green', gitops: 'GitOps', argocd: 'Argo CD', argo_cd: 'Argo CD'};
  for (const [key, feature] of Object.entries(flags)) {
    const value = config[key];
    if (value && (!isMapping(value) || (Object.keys(value).length > 0 && value.enabled !== false))) {
      throw new Error(`Blueprint ${feature} is unsupported for ${provider} deployment targets`);
    }
  }
  if (noTarget) {
    output(provider, 'none', false);
    return provider;
  }
  const targets = provider === 'AZURE' ? azure : digitalocean;
  if (!Object.hasOwn(targets, selected)) throw new Error(`Unsupported ${provider} deployment target ${selected}`);
  const target = targets[selected];
  output(provider, target, ['kubernetes', 'containerapp', 'appplatform', 'webapp'].includes(target) || previewEnabled);
  return provider;
};
