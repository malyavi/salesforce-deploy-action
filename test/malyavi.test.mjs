import {after, before, beforeEach, describe, it}                                 from 'node:test';
import assert                                                                    from 'node:assert/strict';
import {isMalyaviAddress, JOB_SECRETS, malyaviClient, MalyaviRefusal, OPERATION} from '../lib/malyavi.mjs';

/** Asking Malyavi: what is sent, what is masked, and which refusals are asked again. */

const ENV = {
  ACTIONS_ID_TOKEN_REQUEST_URL: 'https://identity.test/token?v=2',
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'request'
};
const ORG = {orgId: '00Dxx0000001gERAAY', url: 'https://malyavi.test'};
const ORG_URL = 'https://example.my.salesforce.com/services/data/v68.0/metadata/deployRequest';
const SIGNED = {operation: 'status', url: ORG_URL, access_token: 'the-access-token', proof: 'p'};
const REFUSED = {error: 'repository_not_registered', message: 'This repository is not\nregistered.'};

const real = {log: console.log, error: console.error};
let printed;
before(() => {
  console.log = () => {
  };
  console.error = (line) => printed.push(String(line));
});
after(() => {
  Object.assign(console, real);
});
beforeEach(() => {
  printed = [];
});

/** A client whose asks are answered in order, with what was asked and slept. */
function client(answers, {env = ENV, target = ORG} = {}) {
  const asks = [];
  const identities = [];
  const slept = [];
  const made = malyaviClient(target, {
    env,
    sleep: async (ms) => {
      slept.push(ms / 1000);
    },
    fetchImpl: async (address, init) => {
      if (String(address).startsWith('https://identity.test')) {
        identities.push(new URL(address));
        return new Response(JSON.stringify({value: `identity-${identities.length}`}));
      }
      asks.push({address, init, body: JSON.parse(init.body)});
      const [status, body, headers] = answers.shift();
      if (status === 'lost') {
        throw Object.assign(new TypeError('fetch failed'), {cause: {code: 'ECONNRESET'}});
      }
      return new Response(typeof body === 'string' ? body : JSON.stringify(body), {status, headers});
    }
  });
  return {...made, asks, identities, slept};
}

describe('asking Malyavi', () => {
  it('shows an identity token made out to the very address it is sent to', async () => {
    for (const url of ['https://malyavi.test', 'https://malyavi.test/base', 'https://elsewhere.test:8443']) {
      const {ask, asks, identities} = client([[200, SIGNED]], {target: {...ORG, url}});
      await ask(OPERATION.STATUS, {deployment_id: '0Af'});
      assert.equal(identities[0].searchParams.get('audience'), url);
      assert.equal(identities[0].searchParams.get('v'), '2');
      assert.equal(asks[0].address, `${url}/v1/deployments/requests`);
      assert.equal(asks[0].init.headers.Authorization, 'Bearer identity-1');
      assert.deepEqual(asks[0].body, {org_id: ORG.orgId, operation: 'status', deployment_id: '0Af'});
    }
  });

  it('does not follow a redirect with the token, and does not ask again', async () => {
    for (const status of [301, 302, 307, 308]) {
      const {ask, asks} = client([[status, '', {Location: 'https://elsewhere.test/'}]]);
      await assert.rejects(() => ask(OPERATION.START), {code: 'redirected', isFinal: true});
      assert.equal(asks.length, 1);
      assert.equal(asks[0].init.redirect, 'manual');
    }
  });

  it('takes an address for the org only when it is Salesforce\'s', async () => {
    for (const host of ['example.my.salesforce.com', 'example--uat.sandbox.my.salesforce.com']) {
      const url = `https://${host}/services/Soap/m/68.0`;
      assert.equal((await client([[200, {...SIGNED, url}]]).ask(OPERATION.START)).url, url);
    }
    for (const url of [
      undefined, '', 'not an address',
      'http://example.my.salesforce.com/x',
      'https://elsewhere.test/x',
      'https://my.salesforce.com/x',
      'https://example.my.salesforce.com.elsewhere.test/x',
      'https://example.my-salesforce.com/x',
      'https://elsewhere.test/example.my.salesforce.com',
      'https://elsewhere.test#.my.salesforce.com',
      'https://elsewhere.test\\.my.salesforce.com',
      'https://example.my.salesforce.com@elsewhere.test/x',
      'https://user@example.my.salesforce.com/x',
      'https://example.my.salesforce.com:8443/x'
    ]) {
      const {ask, asks} = client([[200, {...SIGNED, url}]]);
      await assert.rejects(() => ask(OPERATION.START), {code: 'org_address_refused', isFinal: true}, String(url));
      assert.equal(asks.length, 1);
    }
  });

  it('expects no address with what Malyavi looks up itself', async () => {
    assert.deepEqual(await client([[200, {components: ['A']}]]).ask(OPERATION.COMPONENTS), {components: ['A']});
    assert.deepEqual(await client([[200, {flows: {}}]]).ask(OPERATION.FLOW_VERSIONS), {flows: {}});
  });

  it('masks the identity token and the access token', async () => {
    await client([[200, SIGNED]]).ask(OPERATION.STATUS);
    assert.deepEqual(printed, ['::add-mask::identity-1', '::add-mask::the-access-token']);
  });

  it('reports a refusal as Malyavi\'s own sentence, on one line, and does not ask again', async () => {
    const {ask, asks} = client([[403, REFUSED]]);
    await assert.rejects(() => ask(OPERATION.START), (thrown) => {
      assert.ok(thrown instanceof MalyaviRefusal);
      assert.equal(thrown.message, 'This repository is not registered.');
      assert.equal(thrown.code, REFUSED.error);
      assert.equal(thrown.isFinal, true);
      assert.equal(thrown.exitCode, 1);
      return true;
    });
    assert.equal(asks.length, 1);
  });

  it('asks again after a failure that may pass, each time with a new identity token', async () => {
    const {ask, asks, identities} = client([
      ['lost'], [503, {error: 'org_unavailable', message: 'Later.'}], [502, '<html>'], [200, SIGNED]
    ]);
    assert.equal((await ask(OPERATION.STATUS)).proof, 'p');
    assert.equal(asks.length, 4);
    assert.equal(identities.length, 4);
  });

  it('gives up on one that does not pass, with its sentence', async () => {
    const later = [503, {error: 'org_unavailable', message: 'The org did not answer.'}];
    const {ask, asks} = client([later, later, later, later]);
    await assert.rejects(() => ask(OPERATION.STATUS), {message: 'The org did not answer.', isFinal: false});
    assert.equal(asks.length, 4);
  });

  it('keeps asking for about five minutes when the caller has the patience, but not once it is declined', async () => {
    const down = [503, {error: 'org_unavailable', message: 'Later.'}];
    const {ask, slept} = client(Array(10).fill(down), {target: {...ORG, maxAsks: 10}});
    await assert.rejects(() => ask(OPERATION.STATUS), {message: 'Later.', isFinal: false});
    assert.deepEqual(slept, [2, 4, 8, 16, 32, 60, 60, 60, 60]);

    const declined = client([down, [403, REFUSED]], {target: {...ORG, maxAsks: 10}});
    await assert.rejects(() => declined.ask(OPERATION.STATUS), {code: REFUSED.error, isFinal: true});
    assert.equal(declined.asks.length, 2);
  });

  it('waits as long as Malyavi says when it caps the requests, up to a minute', async () => {
    const capped = (seconds) => [429, {error: 'too_many_requests', message: 'Slow down.'}, {'Retry-After': seconds}];
    const {ask, slept} = client([capped('17'), capped('900'), [200, SIGNED]]);
    await ask(OPERATION.STATUS);
    assert.deepEqual(slept, [17, 60]);
  });

  it('names the permission a job without an identity token is missing', async () => {
    const {ask, asks, requireIdentity} = client([], {env: {}});
    assert.throws(requireIdentity, /`id-token: write`/);
    await assert.rejects(() => ask(OPERATION.START), {code: 'identity_token_missing', isFinal: true});
    assert.equal(asks.length, 0);
  });

  it('lists the variables that would let a command ask in the job\'s place', () => {
    assert.ok(Object.keys(ENV).every((name) => JOB_SECRETS.includes(name)));
  });
});

describe('Malyavi\'s address', () => {
  it('is https, with or without a path', () => {
    for (const address of ['https://malyavi.test', 'https://malyavi.test/base', 'https://malyavi.test:8443']) {
      assert.equal(isMalyaviAddress(address), true, address);
    }
  });

  it('is written one way, so it and the audience cannot differ', () => {
    for (const address of [
      '', 'malyavi.test', 'http://malyavi.test', 'https://', 'https://malyavi.test/', 'https://malyavi.test/base/',
      'https://user@malyavi.test', 'https://user:word@malyavi.test', 'https://malyavi.test?a=b', 'https://malyavi.test/base?',
      'https://malyavi.test#a', 'https://malyavi.test/base#', 'https://Malyavi.test', 'HTTPS://malyavi.test',
      'https://malyavi.test:443', 'https://malyavi.test/a/../base', 'https:\\\\malyavi.test', 'https://malyavi.test/a b'
    ]) {
      assert.equal(isMalyaviAddress(address), false, address);
    }
  });
});
