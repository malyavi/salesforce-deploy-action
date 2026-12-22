import {appendFileSync} from 'node:fs';
import {
  ACCESS_TOKEN,
  COMPONENTS,
  DEPLOY_ID,
  FLOWS,
  INSTANCE_URL,
  MALYAVI_URL,
  ORG_ID,
  RESULTS,
  VALIDATION,
  VALIDATION_ID
}                       from './org.mjs';

/**
 * Preloaded with `--import`: GitHub, Malyavi and the org on the other side of
 * `fetch`, answering from org.mjs, with every request logged and no wait
 * longer than a moment.
 *
 * `FAKE_SCENARIO` is JSON: `result`, what the deployment ends as; `runs`, how
 * many readings come before the end, -1 for never; `record`, the validation
 * record GitHub's tags hold; `promotionRefused`, whether the org turns the
 * quick deploy down; `refuse`, an operation to the refusal it gets, only when
 * asked `about` one deployment if the refusal names it;
 * `identityStatus`, what GitHub answers when asked for an identity token;
 * `redirect`, where Malyavi sends every ask on to; `orgUrl`, the org's address it
 * answers when that is not the org's own;
 * `salesforce`, answers to give first, in order, to each operation — a status,
 * `lost`, or `nonce:<value>`.
 */
const scenario = JSON.parse(process.env.FAKE_SCENARIO || '{}');
const soon = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...args) => soon(fn, Math.min(ms ?? 0, 15), ...args);

const REQUESTS = `${INSTANCE_URL}/services/data/v68.0/metadata/deployRequest`;
const METHODS = {start: 'POST', quick_deploy: 'POST', status: 'GET', cancel: 'PATCH'};
const firsts = structuredClone(scenario.salesforce ?? {});
let proofs = 0;
let readings = 0;
let signedFor = '';
let audience = '';

const log = (entry) => appendFileSync(process.env.FAKE_LOG, `${JSON.stringify(entry)}\n`);
const json = (status, body, headers = {}) => new Response(JSON.stringify(body), {status, headers});

globalThis.fetch = async (address, {method = 'GET', headers = {}, body} = {}) => {
  const url = String(address);
  if (url.startsWith('https://api.github.com/')) {
    return github(url.replace(/.*\/repos\/[^/]+\/[^/]+/, ''), method, body);
  }
  if (url.startsWith('https://identity.test/')) {
    audience = new URL(url).searchParams.get('audience');
    log({identity: audience});
    if (scenario.identityStatus) {
      return json(scenario.identityStatus, {});
    }
    return json(200, {value: 'an-identity-token'});
  }
  if (url.endsWith('/v1/deployments/requests')) {
    return malyavi(url, headers, JSON.parse(body));
  }
  return salesforce(url, method, headers, body);
};

function github(path, method, body) {
  if (method !== 'GET') {
    log({github: `${method} ${path}`, body: JSON.parse(body ?? 'null')});
    return json(200, {});
  }
  if (path.startsWith('/git/ref/tags/ci/validated/') && scenario.record) {
    return json(200, {object: {sha: 'record', type: 'tag'}});
  }
  if (path === '/git/tags/record') {
    return json(200, {message: JSON.stringify(scenario.record), object: {sha: 'x', type: 'commit'}});
  }
  return path.startsWith('/git/') ? json(404, {}) : json(200, {files: []});
}

function malyavi(url, headers, ask) {
  log({malyavi: url.replace('/v1/deployments/requests', ''), ask, authorization: headers.Authorization});
  if (scenario.redirect) {
    return new Response(null, {status: 307, headers: {Location: scenario.redirect}});
  }
  if (audience !== MALYAVI_URL) {
    return json(401, {error: 'identity_token_refused', message: 'The token is made out to another address.'});
  }
  const refusal = scenario.refuse?.[ask.operation];
  if (refusal && (!refusal.about || refusal.about === ask.deployment_id)) {
    return json(refusal.status, {error: refusal.error, message: refusal.message});
  }
  if (ask.org_id !== ORG_ID) {
    return json(403, {error: 'repository_not_registered', message: 'This repository is not registered.'});
  }
  if (ask.operation === 'components') {
    return json(200, {operation: ask.operation, components: COMPONENTS[ask.type] ?? []});
  }
  if (ask.operation === 'flow_versions') {
    return json(200, {operation: ask.operation, flows: FLOWS});
  }
  proofs += 1;
  signedFor = ask.operation;
  const requests = scenario.orgUrl ? REQUESTS.replace(INSTANCE_URL, scenario.orgUrl) : REQUESTS;
  return json(200, {
    operation: ask.operation,
    method: METHODS[ask.operation],
    url: ask.deployment_id ? `${requests}/${ask.deployment_id}` : requests,
    instance_url: INSTANCE_URL,
    access_token: ACCESS_TOKEN,
    proof: `proof-${proofs}`
  });
}

function salesforce(url, method, headers, body) {
  const sent = Buffer.isBuffer(body) ? body.toString('latin1') : String(body ?? '');
  log({
    salesforce: `${method} ${url}`,
    signedFor,
    authorization: headers.Authorization,
    proof: headers.DPoP,
    options: JSON.parse(sent.match(/{"deployOptions":.*}/)?.[0] ?? 'null')?.deployOptions,
    files: [...new Set(sent.match(/[\w/]+\.(?:xml|cls)/g) ?? [])],
    body: headers['Content-Type'] === 'application/json' ? JSON.parse(sent) : undefined
  });
  const first = firsts[signedFor]?.shift();
  if (first === 'lost') {
    throw Object.assign(new TypeError('fetch failed'), {cause: {code: 'ECONNRESET'}});
  }
  if (typeof first === 'string') {
    return json(401, [{
      errorCode: 'INVALID_AUTH_HEADER',
      message: 'nonce'
    }], {'DPoP-Nonce': first.replace('nonce:', '')});
  }
  if (first) {
    return json(first, [{errorCode: 'REFUSED', message: `No, ${ACCESS_TOKEN} is not welcome`}]);
  }
  if (signedFor === 'quick_deploy') {
    return scenario.promotionRefused
      ? json(400, [{errorCode: 'INVALID_ID_FIELD', message: 'The validation can\'t be quick deployed'}])
      : json(201, {id: DEPLOY_ID, validatedDeployRequestId: VALIDATION_ID, deployResult: null});
  }
  if (method === 'POST') {
    return json(201, {id: DEPLOY_ID});
  }
  if (method === 'PATCH') {
    return json(202, {id: DEPLOY_ID});
  }
  if (url.includes(VALIDATION_ID)) {
    return json(200, {id: VALIDATION_ID, deployResult: VALIDATION});
  }
  const runs = scenario.runs ?? 1;
  readings += 1;
  if (runs < 0 || readings <= runs) {
    return json(200, {id: DEPLOY_ID, deployResult: {id: DEPLOY_ID, status: 'InProgress', done: false}});
  }
  const result = structuredClone(RESULTS[scenario.result ?? 'passed']);
  // The API answers a lone entry as an object, not a list of one.
  const {componentFailures} = result.details;
  result.details.componentFailures = componentFailures.length === 1 ? componentFailures[0] : componentFailures;
  return json(200, {
    id: DEPLOY_ID,
    deployResult: url.includes('includeDetails=true') ? result : {...result, details: undefined}
  });
}
