// Data helpers for the direct Azure and DigitalOcean Blueprint actions. No cloud or IaC commands.
const fs = require('node:fs/promises');
const path = require('node:path');
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const slug = /^[a-z0-9][a-z0-9_.-]{0,62}$/;
const requireSafe = (ok, message) => { if (!ok) throw new Error(message); };
const safeSlug = (text) => slug.test(text) && !text.includes('..');
const within = async (root, input) => {
  requireSafe(typeof input === 'string' && input && !input.includes('\\') &&
    !path.isAbsolute(input) && !input.split('/').some((part) => part === '..' || part === '.'),
    'Input paths must be checkout-relative');
  const full = path.resolve(root, input);
  requireSafe((await fs.realpath(full)) === full && full.startsWith(root + path.sep),
    'Input path escaped its directory or used a symlink');
  return full;
};
const readYaml = async (exec, file) => {
  const { stdout } = await exec.getExecOutput('yq', ['eval', '-o=json', '.', file], { silent: true });
  const data = JSON.parse(stdout);
  requireSafe(data && typeof data === 'object' && !Array.isArray(data), 'Expected a YAML mapping');
  return data;
};
const normalize = (target) => ({
  aks: 'kubernetes', doks: 'kubernetes', k8s: 'kubernetes',
  functions: 'function', containerapps: 'containerapp'
})[target] || target;

const blockers = (data) => data.blue_green || ['gitops', 'argocd', 'argo_cd'].some((key) => data[key] === true || data[key]?.enabled);

async function readApplication(exec, env) {
  const workspace = await fs.realpath(env.GITHUB_WORKSPACE);
  const source = await within(workspace, env.DEPLOY_SOURCE);
  const blueprint = await within(workspace, env.DEPLOY_BLUEPRINT);
  const config = await within(source, '.cloudopsworks/vars');
  const global = await readYaml(exec, await within(config, 'inputs-global.yaml'));
  return { source, blueprint, config, global };
}

function releaseOperation(env, context) {
  requireSafe(!env.DEPLOY_QUALIFIER, 'Native blue/green qualifiers are unsupported');
  requireSafe(['tofu', 'terraform'].includes(env.TG_TF_PATH), 'Unsupported Terraform engine');
  requireSafe(['true', 'false'].includes(env.DEPLOY_DESTROY) && ['true', 'false'].includes(env.DEPLOY_UNLOCK) &&
    !(env.DEPLOY_DESTROY === 'true' && env.DEPLOY_UNLOCK === 'true'), 'Choose exactly one operation');
  const operation = env.DEPLOY_DESTROY === 'true' ? 'destroy' : env.DEPLOY_UNLOCK === 'true' ? 'unlock' : 'deploy';
  if (operation === 'unlock') {
    requireSafe(context.eventName === 'workflow_dispatch' && uuid.test(env.DEPLOY_LOCK),
      'Force unlock requires manual dispatch and an exact lock ID');
  } else {
    requireSafe(!env.DEPLOY_LOCK, 'A lock ID is only valid for force unlock');
  }
  requireSafe(safeSlug(env.DEPLOY_ENVIRONMENT) && safeSlug(env.DEPLOY_RELEASE) &&
    env.DEPLOY_NAME.split('/').length <= 3 && env.DEPLOY_NAME.split('/').every(safeSlug) &&
    /^[1-9][0-9]*$/.test(env.GITHUB_REPOSITORY_ID), 'Invalid deployment identity');
  return operation;
}

async function requireCurrentPreview(github, context, env) {
  const { number, action, pull_request: eventPr } = context.payload;
  const { owner, repo } = context.repo;
  const destroying = env.DEPLOY_DESTROY === 'true';
  const sameRepository = pr => String(pr?.base?.repo?.id) === env.GITHUB_REPOSITORY_ID &&
    pr?.head?.repo?.id === pr?.base?.repo?.id;
  requireSafe(context.eventName === 'pull_request' && owner && repo && Number.isSafeInteger(number) && number > 0 &&
    env.DEPLOY_PR === 'pr' + number && env.DEPLOY_UNLOCK === 'false' && ['true', 'false'].includes(env.DEPLOY_DESTROY) &&
    Number.isSafeInteger(eventPr?.id) && eventPr.id > 0 && eventPr.number === number && sameRepository(eventPr) &&
    (destroying ? action === 'closed' : ['opened', 'synchronize', 'edited', 'reopened'].includes(action)),
    'Expected the exact same-repository pull request and preview operation');
  let current;
  try {
    ({ data: current } = await github.rest.pulls.get({ owner, repo, pull_number: number }));
  } catch (error) {
    const status = error?.status;
    const reason = Number.isInteger(status) && status >= 400 && status <= 599 ? ' (HTTP ' + status + ')' : '';
    throw new Error('Could not verify the current pull request' + reason + '; refusing preview changes');
  }
  requireSafe(current?.id === eventPr.id && current.number === number && sameRepository(current),
    'Current pull request identity no longer matches the preview event');
  if (destroying) {
    requireSafe(eventPr.state === 'closed' && Number.isFinite(Date.parse(eventPr.closed_at)) &&
      current.state === 'closed' && current.closed_at === eventPr.closed_at,
      'Stale preview destroy: pull request is no longer closed by this event');
  } else {
    requireSafe(eventPr.state === 'open' && current.state === 'open' &&
      eventPr.head?.sha && current.head?.sha === eventPr.head.sha &&
      eventPr.base?.ref && current.base?.ref === eventPr.base.ref,
      'Stale preview deploy: pull request is closed or its head or base changed');
  }
}

async function mergeYaml(exec, files) {
  const { stdout } = await exec.getExecOutput('yq',
    ['eval-all', '-o=json', '. as $item ireduce ({}; . * $item)', ...files], { silent: true });
  const data = JSON.parse(stdout);
  requireSafe(data && typeof data === 'object' && !Array.isArray(data), 'Expected merged YAML mapping');
  return data;
}

async function readEnvironmentInputs(exec, application, overlay, provider, operation, preview) {
  const { config, global } = application;
  const overlayFile = await within(config, overlay);
  const overlayData = await readYaml(exec, overlayFile);
  requireSafe(!overlayData.cloud || typeof overlayData.cloud === 'string' && overlayData.cloud.toLowerCase() === provider,
    'An environment overlay cannot select a different provider');
  const inputs = await mergeYaml(exec, [path.join(config, 'inputs-global.yaml'), overlayFile]);
  requireSafe(!blockers(global) && !blockers(inputs), 'Native blue/green and GitOps are unsupported');
  if (!preview && operation === 'deploy') {
    requireSafe(inputs.disable_deploy !== true, 'Deployment is disabled for the selected configuration');
  }
  return { inputs, overlay: overlayData };
}

// Normalize each file before overlaying it, so an environment wins even if
// only one of the files has been migrated. Arrays (including []) replace.
const isMap = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const mergeMaps = (base, overrides) => ({...base, ...Object.fromEntries(
  Object.entries(overrides).map(([k, v]) => [k, Object.hasOwn(base, k) && isMap(base[k]) && isMap(v)
    ? mergeMaps(base[k], v) : v])
)});
const nonHelmFields = new Set([
  'containerapp', 'webapp', 'function', 'static', 'apim', 'appplatform', 'kubernetes', 'artifact_path',
  // Historically served as provider-level fallbacks; preserve their precedence.
  'cluster_name', 'cluster_id', 'resource_group', 'external_secrets', 'existing_secret_name', 'secrets_path_filter',
]);

function workloadLayer(provider, target, doc) {
  const mapping = (obj, key) => {
    if (!Object.hasOwn(obj, key)) return {};
    requireSafe(isMap(obj[key]), key + ' must be a YAML mapping');
    return obj[key];
  };
  const native = doc[provider] == null ? {} : mapping(doc, provider);
  const legacy = native[target] == null ? {} : mapping(native, target);
  requireSafe(!(Object.hasOwn(doc, 'artifact_path') && Object.hasOwn(native, 'artifact_path')),
    'Do not mix artifact_path and ' + provider + '.artifact_path in one file');
  const artifact = Object.hasOwn(doc, 'artifact_path') ? doc : native;
  const layer = Object.hasOwn(artifact, 'artifact_path') ? {artifact_path: artifact.artifact_path} : {};
  requireSafe(!(Object.hasOwn(doc, target) && Object.hasOwn(native, target)),
    'Do not mix ' + target + ' and ' + provider + '.' + target + ' in one file');
  return {...layer, settings: Object.hasOwn(doc, target) ? mapping(doc, target) : legacy};
}

function workloadInputs(provider, target, global, overlay) {
  return mergeMaps(workloadLayer(provider, target, global), workloadLayer(provider, target, overlay));
}

async function readWorkloadInputs(exec, config, overlay, provider, target) {
  const files = await Promise.all(['inputs-global.yaml', overlay].map(async name =>
    readYaml(exec, await within(config, name))));
  return workloadInputs(provider, target, ...files);
}

async function readInputs(exec, application, overlayFile, provider, operation, preview) {
  const {inputs, overlay} = await readEnvironmentInputs(exec, application, overlayFile, provider, operation, preview);
  const target = preview ? 'kubernetes' : normalize(application.global.cloud_type);
  if (target === 'kubernetes') {
    // Provider-level defaults and the nested Kubernetes block already coexist.
    // Run the old layout unchanged if either file still uses it: moving flat
    // defaults onto the nested block here could silently change the cluster,
    // namespace, chart or SecretStore selected by an existing deployment.
    if ([application.global, overlay].some(doc => doc[provider]?.kubernetes != null)) return inputs;
    const native = inputs[provider] ?? {};
    requireSafe(isMap(native), provider + ' must be a YAML mapping');
    const settings = Object.fromEntries(Object.entries(native).filter(([key, value]) =>
      !nonHelmFields.has(key) && !(key === 'secrets' && value == null)));
    // A top-level namespace already owns the release identity. Allow the
    // direct provider key as an alternative only when no shared one is set.
    if (inputs.namespace || application.global.namespace) delete settings.namespace;
    return {...inputs, [provider]:{...native, kubernetes:settings}};
  }

  const selected = workloadInputs(provider, target, application.global, overlay);
  // Keep the generated Terragrunt input contract private and stable. Only the
  // selected provider is projected; other clouds and APIM use their own paths.
  const native = {...inputs[provider], [target]:selected.settings};
  if (Object.hasOwn(selected, 'artifact_path')) native.artifact_path = selected.artifact_path;
  return {...inputs, [provider]:native};
}

function validateApimSettings(settings, allowed, label) {
  requireSafe(settings && typeof settings === 'object' && !Array.isArray(settings),
    'Set ' + label + ' in the API environment overlay');
  const unknown = Object.keys(settings).filter(key => !allowed.includes(key));
  requireSafe(!unknown.length,
    'Unsupported ' + label + ' settings: ' + unknown.join(', ') +
    '. Application publishing owns only the application API and its policy_xml; manage the APIM service, global policy, and products in separate terragrunt-project-template IaC.' +
    (unknown.includes('product_ids') ? ' Use required_product_ids only to check that prerequisites already exist.' : ''));
}

async function readApimArtifact(exec, directory, stem) {
  for (const ext of ['json', 'yaml', 'yml']) {
    const relative = stem + '.' + ext;
    const file = await fs.lstat(path.join(directory, relative)).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!file) continue;
    const artifact = await within(directory, relative);
    requireSafe(file.isFile(), 'Expected a regular OpenAPI file');
    const spec = await readYaml(exec, artifact);
    if (ext === 'json') JSON.parse(await fs.readFile(artifact, 'utf8'));
    const swagger = spec.swagger === '2.0';
    requireSafe(swagger ? ext === 'json' : typeof spec.openapi === 'string' && /^3\.(0\.[0-3]|1\.0)$/.test(spec.openapi),
      'Expected OpenAPI 3.0.0–3.0.3, OpenAPI 3.1.0, or Swagger 2.0 JSON: ' + relative);
    return { artifact, contentFormat: ext !== 'json' ? 'openapi' : swagger ? 'swagger-json' : 'openapi+json' };
  }
  throw new Error('API file not found in api_files_dir: ' + stem);
}

async function readApimCatalog(exec, application, overlay, env, release, operation, legacySettings = overlay.azure?.apim) {
  const { config, global, source } = application;
  const settings = overlay.azure;
  const serviceFields = ['api_management_name', 'resource_group'];
  const defaultFields = ['service_url', 'subscription_required', 'required_product_ids', 'policy_xml'];
  const apiFields = ['path', 'display_name', 'revision', 'content_format'];
  const definitions = overlay.azure_apim;
  const legacy = env.DEPLOY_ARTIFACT || ['openapi_path', ...apiFields, 'service_url', 'subscription_required', 'policy_xml']
    .some(key => Object.hasOwn(legacySettings || {}, key));
  if (!Object.hasOwn(overlay, 'azure_apim') && legacy) {
    requireSafe(![...defaultFields, 'api_management_name'].some(key => Object.hasOwn(settings || {}, key)),
      'Do not mix flat Azure API defaults with a legacy singleton; set azure_apim for a catalog');
    validateApimSettings(legacySettings, [...serviceFields, ...apiFields, ...defaultFields, 'openapi_path'], 'azure.apim');
    return null;
  }

  requireSafe(Array.isArray(definitions) && definitions.length > 0,
    'Set a non-empty azure_apim list in the API environment overlay; apigw_definitions is for AWS');
  requireSafe(!Object.hasOwn(settings || {}, 'apim') && !env.DEPLOY_ARTIFACT,
    'Do not mix legacy azure.apim or artifact_path with azure_apim; put shared API defaults directly under azure');
  validateApimSettings(settings, [...serviceFields, ...defaultFields], 'azure');
  const resource_group = settings.resource_group || env.AZURE_RG;
  requireSafe(typeof resource_group === 'string' && /^[A-Za-z0-9_.()-]{1,90}$/.test(resource_group),
    'Set a valid azure.resource_group or Azure environment resource group');
  requireSafe(typeof settings.api_management_name === 'string' &&
    /^[A-Za-z][A-Za-z0-9-]{0,48}[A-Za-z0-9]$/.test(settings.api_management_name),
    'Set azure.api_management_name to a pre-provisioned service');
  const catalog = await readYaml(exec, await within(config, 'apigw/apis-global.yaml'));
  requireSafe(Array.isArray(catalog.apis) && catalog.apis.length > 0,
    'Define apis in apis-global.yaml and matching azure_apim entries in the API environment overlay');
  const keyOf = entry => {
    requireSafe(entry && typeof entry.name === 'string' && typeof entry.version === 'string' &&
      safeSlug(entry.name) && safeSlug(entry.version), 'API names and versions must be lowercase path-safe strings');
    return entry.name + '/' + entry.version;
  };
  const byKey = new Map();
  for (const entry of definitions) {
    const key = keyOf(entry);
    requireSafe(!byKey.has(key), 'Duplicate API environment entry: ' + key);
    byKey.set(key, entry);
  }
  const apis = Object.create(null);
  const apiNames = new Set();
  const apiPaths = new Set();
  const directory = operation === 'deploy' ? await within(source, global.api_files_dir ?? 'apifiles') : null;
  for (const entry of catalog.apis) {
    const key = keyOf(entry);
    const definition = byKey.get(key);
    requireSafe(!Object.hasOwn(apis, key) && definition, 'Missing or duplicate API definition: ' + key);
    const { name, version, file_name, api_name = [release, name, version].join('-'), ...overrides } = definition;
    validateApimSettings(overrides, [...apiFields, ...defaultFields], 'azure_apim[' + key + ']');
    requireSafe(typeof file_name === 'string' && file_name.split('/').every(s => /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(s)),
      'API file_name must be a relative spec stem under api_files_dir');
    requireSafe(typeof api_name === 'string' && /^[a-z0-9][a-z0-9_.-]{0,79}$/.test(api_name) &&
      !api_name.includes('..') && !apiNames.has(api_name), 'Invalid or duplicate APIM API name: ' + key);
    const apiPath = overrides.path ?? key;
    requireSafe(typeof apiPath === 'string' && apiPath.trim() === apiPath && apiPath.length > 0,
      'Set a distinct APIM API path: ' + key);
    const route = apiPath.replace(/^\/+|\/+$/g, '').toLowerCase();
    requireSafe(route && !apiPaths.has(route), 'Duplicate APIM API path: ' + apiPath);
    apiNames.add(api_name);
    apiPaths.add(route);
    const artifact = { version: env.DEPLOY_VERSION, destroy: operation !== 'deploy' };
    const apim_definition = { ...definition, path: apiPath };
    if (directory) {
      const spec = await readApimArtifact(exec, directory, file_name);
      artifact.openapi_path = spec.artifact;
      requireSafe(overrides.content_format == null || overrides.content_format === spec.contentFormat,
        'APIM content_format does not match the spec selected by file_name: ' + key);
      apim_definition.content_format = spec.contentFormat;
    }
    apis[key] = { api_name, apim_definition, artifact };
  }
  return { azure_configuration: { ...settings, resource_group }, apis };
}

async function readState(exec, directory, provider, text) {
  const stateFile = path.join(directory, 'state.yaml');
  await fs.writeFile(stateFile, text, { mode: 0o600 });
  let state = await readYaml(exec, stateFile);
  const backend = provider === 'azure' ? 'azurerm' : 'spaces';
  if (Object.keys(state).length === 1 && state[backend] && typeof state[backend] === 'object') {
    requireSafe(!Object.hasOwn(state[backend], 'type'), 'Nested backend type must not be overridden');
    state = { ...state[backend], type: backend };
  }
  const expectedState = provider === 'azure' ? {
    resource_group_name: /^[A-Za-z0-9_.()-]{1,90}$/, storage_account_name: /^[a-z0-9]{3,24}$/,
    container_name: /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/
  } : { region: /^[a-z]{2,5}[1-9][0-9]?$/, bucket: /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/ };
  requireSafe(state.type === backend && Object.keys(state).length === Object.keys(expectedState).length + 1 &&
    Object.entries(expectedState).every(([key, rule]) => typeof state[key] === 'string' && rule.test(state[key])),
    'Invalid backend configuration; no credential fields are accepted');
  return state;
}

// Stage the same environment/preview file bundles as EKS. Terraform reads only
// immediate files from each enabled directory; do not follow checkout symlinks.
async function stageHelmFiles(source, inputs, settings, scratch, environment, preview) {
  const selections = ['config_map', 'secret_files'].flatMap(key => {
    const item = { ...inputs[key], ...settings[key] };
    return item?.enabled === true && !(key === 'secret_files' && item.existing_secret_name)
      ? [item.files_path ?? ''] : [];
  });
  if (!selections.length) return null;
  requireSafe(safeSlug(environment), 'Invalid Kubernetes bundle environment');
  const bundle = await within(source, preview ? '.cloudopsworks/vars/preview/values' : '.cloudopsworks/values/' + environment);
  const root = path.join(scratch, 'kubernetes-values');
  await fs.mkdir(root, {mode: 0o700});
  for (const relative of new Set(selections)) {
    requireSafe(typeof relative === 'string' && (relative === '' ||
      relative.split('/').every(part => /^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(part))),
      'Bundle files_path must be relative to the environment values directory');
    const src = relative ? await within(bundle, relative) : bundle;
    const dest = path.join(root, relative);
    await fs.mkdir(dest, {recursive: true, mode: 0o700});
    const entries = await fs.readdir(src, {withFileTypes: true});
    let count = 0;
    for (const entry of entries) {
      if (entry.isDirectory() || ['.empty', '.placeholder'].includes(entry.name)) continue;
      requireSafe(entry.isFile() && /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(entry.name),
        'Expected regular Kubernetes bundle files; hidden files and symlinks are not allowed');
      await fs.copyFile(await within(src, entry.name), path.join(dest, entry.name));
      count++;
    }
    requireSafe(count > 0, 'An enabled Kubernetes file bundle contains no files');
  }
  return root;
}

async function readHelm(exec, application, inputs, settings, scratch, name, environment, preview) {
  const { source, blueprint, config, global } = application;
  let chart = settings.chart || inputs.helm_chart_name || inputs.helm_chart;
  let repo = settings.chart_repository || inputs.chart_repository || inputs.helm_repo_url;
  if (!repo && typeof chart === 'string' && chart.startsWith('oci://')) {
    const boundary = chart.lastIndexOf('/');
    requireSafe(boundary > 'oci://'.length, 'An OCI chart requires a registry and package');
    repo = chart.slice(0, boundary);
    chart = chart.slice(boundary + 1);
  }
  if (repo || chart?.startsWith('oci://')) {
    requireSafe(!repo || /^(https|oci):\/\/[^\s]+$/.test(repo), 'Invalid Helm repository');
    requireSafe(chart && /^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.+-]+)?$/.test(
      settings.chart_version || inputs.chart_version || inputs.helm_chart_version || ''),
      'Remote chart requires an exact version');
  }
  if (repo) requireSafe(typeof chart === 'string' && /^[A-Za-z0-9_.-]+$/.test(chart),
    'A remote chart requires a package name');
  const selectedChart = repo ? chart :
    inputs.helm_chart_path || chart ? await within(source, inputs.helm_chart_path || chart) :
    await within(blueprint, 'kubernetes/helm/charts');
  const primaryValues = await within(config, preview ? 'preview/values.yaml' :
    'helm/values-' + environment + '.yaml');
  const valuesFiles = [];
  for (const relative of settings.values_files || []) valuesFiles.push(await within(source, relative));
  const inlineValues = settings.values || [];
  for (const [index, value] of inlineValues.entries()) {
    requireSafe(typeof value === 'string', 'Helm values must be YAML strings');
    const file = path.join(scratch, 'helm-' + index + '.yaml');
    await fs.writeFile(file, value, { mode: 0o600 });
    valuesFiles.push(file);
  }
  valuesFiles.push(primaryValues);
  const values = await mergeYaml(exec, valuesFiles);
  const overrides = { ...inputs.helm_values_overrides, ...settings.values_overrides };
  if (preview && global.preview.domain) {
    requireSafe(/^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?(?:\.[a-z0-9](?:[-a-z0-9]*[a-z0-9])?)+$/.test(global.preview.domain),
      'Invalid preview DNS domain');
    const host = name + '.' + global.preview.domain;
    Object.assign(overrides, { 'ingress.host': host, 'ingress.rules[0].host': host,
      'ingress.tls.secretName': name + '-tls', 'ingress.tls.enabled': true });
  }
  for (const [key, value] of Object.entries(overrides)) {
    const fields = key.match(/(?:\\.|[^.\[\]\\])+|\[\d+\]/g)?.map((part) =>
      part.startsWith('[') ? Number(part.slice(1, -1)) : part.replace(/\\(.)/g, '$1'));
    requireSafe(fields?.length && fields.every((part) => typeof part === 'number' ? part < 1000 :
      !['__proto__', 'prototype', 'constructor'].includes(part)), 'Invalid Helm override path');
    let parent = values;
    for (const [index, part] of fields.entries()) {
      if (index === fields.length - 1) parent[part] = value;
      else {
        const next = typeof fields[index + 1] === 'number' ? [] : {};
        if (!parent[part] || typeof parent[part] !== 'object' || Array.isArray(parent[part]) !== Array.isArray(next)) {
          parent[part] = next;
        }
        parent = parent[part];
      }
    }
  }
  const valuesRoot = await stageHelmFiles(source, inputs, settings, scratch, environment, preview);
  return { chart: selectedChart, repository: repo?.replace(/\/$/, '') || '', values, valuesRoot };
}

function webAppMode(settings) {
  const mode = settings.artifact_mode ?? 'package';
  requireSafe(['package', 'image'].includes(mode), 'Invalid Azure Web App artifact_mode');
  return mode;
}

function resolveRelease(env, application, inputs, provider, preview, target, operation, name) {
  const { global } = application;
  const globalNative = global[provider] || {};
  const localNative = inputs[provider] || {};
  const settings = ['kubernetes', 'apim'].includes(target)
    ? {...globalNative[target], ...localNative[target]} : localNative[target] ?? {};
  // Remove when the pinned App Platform module can resolve project_name.
  // v1.0.0 otherwise ignores the name and can deploy to the account default.
  if (provider === 'digitalocean' && target === 'appplatform' && operation === 'deploy') {
    requireSafe(settings.project_name == null, 'App Platform project_name is not supported by the pinned module; use project_id');
  }
  const mode = target === 'webapp' ? webAppMode(settings) :
    ({kubernetes:'image', containerapp:'image', appplatform:'image', function:'package', apim:'openapi', static:'static'})[target];
  requireSafe(operation !== 'deploy' || mode !== 'image' ||
    /^[a-z0-9][a-z0-9.-]+(?::[0-9]+)?\/[a-z0-9][a-z0-9._/-]*@sha256:[0-9a-f]{64}$/.test(env.DEPLOY_IMAGE),
    'A published digest is required for an image deployment');
  const explicitClusterId = settings.cluster_id || localNative.cluster_id || globalNative.cluster_id;
  const cluster = settings.cluster_name || localNative.cluster_name || inputs.cluster_name ||
    globalNative.cluster_name || global.cluster_name || env.DEPLOY_CLUSTER ||
    (provider === 'digitalocean' ? explicitClusterId : undefined);
  const clusterId = explicitClusterId || cluster;
  const group = settings.resource_group || localNative.resource_group || globalNative.resource_group || env.AZURE_RG || '';
  const namespace = preview ? name : settings.namespace || inputs.namespace || global.namespace || '';
  if (target === 'kubernetes') {
    const dns = /^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?$/;
    requireSafe(dns.test(name) && name.length <= 53 && dns.test(namespace) && namespace.length <= 63,
      'Invalid Helm release name or Kubernetes namespace');
    requireSafe(operation === 'unlock' || /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(clusterId || ''),
      'Invalid Kubernetes cluster name');
    requireSafe(operation === 'unlock' || provider !== 'azure' || /^[a-zA-Z0-9_.()-]{1,90}$/.test(group),
      'Invalid AKS resource group');
  }
  return { namespace, resourceGroup: group, cluster, clusterId, settings, mode };
}

async function resolveArtifact(env, source, scratch, provider, settings, inputs, _global, operation, mode) {
  if (operation !== 'deploy' || !['package', 'static', 'openapi'].includes(mode)) return '';
  const artifact = env.DEPLOY_ARTIFACT || (mode === 'openapi' ? settings.openapi_path :
    inputs[provider]?.artifact_path);
  requireSafe(typeof artifact === 'string' && artifact, 'Set the required relative deployment artifact path');
  if (mode === 'openapi') return within(source, artifact);
  requireSafe(/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/.test(artifact) &&
    !artifact.split('/').some((part) => ['.', '..'].includes(part)), 'Invalid deployment artifact path');
  return mode === 'static' ? path.join(scratch, 'build_artifacts') :
    path.join(scratch, 'build_artifacts', path.basename(artifact));
}

async function verifyStaticArtifact(directory, provider, settings = {}) {
  requireSafe((await fs.stat(directory)).isDirectory(), 'Expected a static artifact directory');
  const portable = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/;
  const required = new Set(provider === 'azure' ?
    [settings.index_document ?? 'index.html', settings.error_404_document].filter(value => value != null) :
    ['index.html']);
  const pending = [''];
  while (pending.length) {
    const base = pending.pop();
    for (const entry of await fs.readdir(path.join(directory, base), { withFileTypes: true })) {
      const relative = base ? base + '/' + entry.name : entry.name;
      requireSafe((entry.isFile() || entry.isDirectory()) &&
        !['.git', '.terraform', '.github'].includes(entry.name) && !/^\.env(?:\.|$)/.test(entry.name),
        'Refusing local environment data or non-regular files in the static build');
      // The Spaces module validates uploaded file paths, not empty directories.
      if (entry.isDirectory()) pending.push(relative);
      else {
        requireSafe(provider !== 'digitalocean' || relative.split('/').every(part => portable.test(part)),
          'DigitalOcean Spaces static files must use portable paths without leading-dot components');
        required.delete(relative);
      }
    }
  }
  requireSafe(required.size === 0, 'Static build is missing required documents: ' + [...required].join(', '));
}

module.exports = { requireSafe, uuid, within, normalize, readApplication, releaseOperation, requireCurrentPreview, readInputs, workloadInputs, readWorkloadInputs, readEnvironmentInputs, readApimCatalog,
  readState, resolveRelease, resolveArtifact, webAppMode, readHelm, stageHelmFiles, verifyStaticArtifact };
