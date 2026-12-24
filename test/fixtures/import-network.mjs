import {execFileSync, spawnSync}                         from 'node:child_process';
import {appendFileSync}                                  from 'node:fs';
import {ACCESS_TOKEN, INSTANCE_URL, MALYAVI_URL, ORG_ID} from './org.mjs';

/**
 * Preloaded with `--import`: GitHub's identity token, Malyavi and the SOAP
 * Metadata API on the other side of `fetch`, with every request logged and no
 * wait longer than a moment.
 *
 * `FAKE_ORG` is JSON: `types`, each described type with its `children` and
 * whether it is `inFolder`; `lists`, the rows of a type, or of `type/folder`;
 * `files`, what a retrieve of a type holds, by path; `refuse`, a type to the
 * reason its retrieve fails, and `unlisted` likewise for its listing, or that of
 * `type/folder`; `unread`, how many readings of a retrieve fail first; `outage`,
 * how many asks Malyavi fails, `after` how many it answered;
 * `malyavi`, a refusal of every ask; `redirect`, where Malyavi sends every ask
 * on to; `orgUrl`, the org's address it answers when that is not the org's own;
 * `stale`, how many proofs are refused first; `tagless`, whether GitHub refuses
 * to write a tag; `deploys`, a commit that a deployment records as live, in the
 * tag `ci/deployed/main`, while the import is reading.
 *
 * A tag is written through GitHub's API to the repository `origin` names, which
 * is where the import pushes too.
 */
const org = JSON.parse(process.env.FAKE_ORG || '{}');
const soon = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...args) => soon(fn, Math.min(ms ?? 0, 5), ...args);

const log = (entry) => appendFileSync(process.env.FAKE_LOG, `${JSON.stringify(entry)}\n`);
const json = (status, body) => new Response(JSON.stringify(body), {status});
const soap = (body, status = 200) => new Response(
  '<?xml version="1.0" encoding="UTF-8"?><soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" ' +
  'xmlns="http://soap.sforce.com/2006/04/metadata" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">' +
  `<soapenv:Body>${body}</soapenv:Body></soapenv:Envelope>`, {status}
);
const fault = (code, text) => soap(
  `<soapenv:Fault><faultcode>sf:${code}</faultcode><faultstring>${code}: ${text}</faultstring></soapenv:Fault>`, 500
);
const all = (xml, name) => [...xml.matchAll(new RegExp(`<m:${name}>([^<]*)</m:${name}>`, 'g'))].map(([, text]) => text);

let proofs = 0;
let unread = org.unread ?? 0;
let down = org.outage?.asks ?? 0;
let audience = '';
let stale = org.stale ?? 0;
const retrieves = [];

/** GitHub's two ways to write a tag: PATCH moves one, and POST makes one. */
function github(method, path, {ref, sha}) {
  const name = ref ?? path.replace('/git/refs/', 'refs/');
  log({github: `${method} ${path}`, ref: name, sha});
  if (org.tagless) {
    return json(403, {message: 'Resource not accessible by integration'});
  }
  const origin = execFileSync('git', ['remote', 'get-url', 'origin'], {encoding: 'utf8'}).trim();
  const isThere = spawnSync('git', ['-C', origin, 'show-ref', '--verify', '--quiet', name]).status === 0;
  if (isThere !== (method === 'PATCH')) {
    return json(422, {message: isThere ? 'Reference already exists' : 'Reference does not exist'});
  }
  execFileSync('git', ['-C', origin, 'update-ref', name, sha]);
  return json(200, {ref: name, object: {sha}});
}

globalThis.fetch = async (address, {method = 'GET', headers = {}, body = ''} = {}) => {
  const url = String(address);
  if (url.startsWith('https://api.github.com/')) {
    return github(method, url.replace(/.*\/repos\/[^/]+\/[^/]+/, ''), JSON.parse(body));
  }
  if (url.startsWith('https://identity.test/')) {
    audience = new URL(url).searchParams.get('audience');
    log({identity: audience});
    return json(200, {value: 'an-identity-token'});
  }
  if (url.endsWith('/v1/deployments/requests')) {
    const ask = JSON.parse(body);
    log({ask, malyavi: url.replace('/v1/deployments/requests', '')});
    if (org.redirect) {
      return new Response(null, {status: 307, headers: {Location: org.redirect}});
    }
    if (audience !== MALYAVI_URL) {
      return json(401, {error: 'identity_token_refused', message: 'The token is made out to another address.'});
    }
    if (org.malyavi || ask.org_id !== ORG_ID) {
      return json(403, org.malyavi ?? {error: 'repository_not_registered', message: 'Not registered.'});
    }
    if (down > 0 && proofs >= org.outage.after) {
      down -= 1;
      return json(503, {error: 'unavailable', message: 'Malyavi is down.'});
    }
    proofs += 1;
    return json(200, {
      method: 'POST', url: `${org.orgUrl ?? INSTANCE_URL}/services/Soap/m/68.0`, instance_url: INSTANCE_URL,
      access_token: ACCESS_TOKEN, proof: `proof-${proofs}`
    });
  }

  const [, call] = body.match(/<soapenv:Body><m:(\w+)>/);
  const [type] = all(body, 'type');
  const [folder] = all(body, 'folder');
  log({
    call,
    type,
    folder,
    url,
    authorization: headers.Authorization,
    token: all(body, 'sessionId')[0],
    proof: all(body, 'proof')[0]
  });
  if (stale > 0) {
    stale -= 1;
    return fault('INVALID_SESSION_ID', 'Invalid Session ID found in SessionHeader');
  }
  return ANSWERS[call](body, type, folder);
};

const ANSWERS = {
  describeMetadata: () => soap(`<describeMetadataResponse><result>${org.types.map(({name, children = [], inFolder}) =>
    `<metadataObjects>${children.map((child) => `<childXmlNames>${child}</childXmlNames>`).join('')}` +
    `<directoryName>x</directoryName><inFolder>${Boolean(inFolder)}</inFolder><xmlName>${name}</xmlName></metadataObjects>`
  ).join('')}<organizationNamespace></organizationNamespace></result></describeMetadataResponse>`),

  listMetadata(body, type, folder) {
    const listing = folder ? `${type}/${folder}` : type;
    if (org.unlisted?.[listing]) {
      return fault('INVALID_TYPE', org.unlisted[listing]);
    }
    const rows = org.lists[listing] ?? [];
    return soap(rows.length === 0 ? '<listMetadataResponse/>' : `<listMetadataResponse>${rows.map((row) => {
      const {name, namespace = '', state} = typeof row === 'string' ? {name: row} : row;
      return `<result><fullName>${name}</fullName>${state ? `<manageableState>${state}</manageableState>` : ''}` +
        `<namespacePrefix>${namespace}</namespacePrefix><type>${type}</type></result>`;
    }).join('')}</listMetadataResponse>`);
  },

  retrieve(body) {
    retrieves.push({names: all(body, 'name'), readings: 0});
    log({retrieves: all(body, 'name'), members: all(body, 'members')});
    return soap(`<retrieveResponse><result><done>false</done><id>${retrieves.length - 1}</id><state>Queued</state></result></retrieveResponse>`);
  },

  checkRetrieveStatus(body) {
    if (unread > 0) {
      unread -= 1;
      return fault('UNKNOWN_EXCEPTION', 'Try again');
    }
    const retrieve = retrieves[Number(all(body, 'asyncProcessId')[0])];
    retrieve.readings += 1;
    if (org.deploys) {
      const origin = execFileSync('git', ['remote', 'get-url', 'origin'], {encoding: 'utf8'}).trim();
      execFileSync('git', ['-C', origin, 'update-ref', 'refs/tags/ci/deployed/main', org.deploys]);
    }
    if (retrieve.readings < 2) {
      return soap('<checkRetrieveStatusResponse><result><done>false</done><status>Pending</status><success>false</success>' +
        '<zipFile xsi:nil="true"/></result></checkRetrieveStatusResponse>');
    }
    const why = retrieve.names.map((name) => org.refuse?.[name]).find(Boolean);
    const files = Object.assign({}, ...retrieve.names.map((name) => org.files?.[name]));
    return soap(`<checkRetrieveStatusResponse><result><done>true</done>${why ? `<errorMessage>${why}</errorMessage>` : ''}` +
      `<status>${why ? 'Failed' : 'Succeeded'}</status><success>${!why}</success>${why
        ? '<zipFile xsi:nil="true"/>'
        : `<zipFile>${Buffer.from(JSON.stringify(files)).toString('base64')}</zipFile>`
      }</result></checkRetrieveStatusResponse>`);
  }
};
