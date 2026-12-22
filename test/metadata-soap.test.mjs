import {after, before, describe, it} from 'node:test';
import {readFileSync}                from 'node:fs';
import assert                        from 'node:assert/strict';
import {MalyaviRefusal}              from '../lib/malyavi.mjs';
import {metadataSoap}                from '../lib/metadata-soap.mjs';

/** The SOAP reads: what each sends, how an answer is read, and what a refusal or a slow retrieve does. */

const TOKEN = '00Dxx!<token>&';
const real = console.log;
before(() => {
  console.log = () => {
  };
});
after(() => {
  console.log = real;
});

/** The reads over answers given in order: `[status, body]`, or an error code to fail with. */
function soap(answers, seams = {}) {
  const asks = [];
  const sent = [];
  const waits = [];
  const reads = metadataSoap({
    ask: async (operation, details) => {
      asks.push({operation, ...details});
      return {
        url: 'https://example.my.salesforce.com/services/Soap/m/68.0',
        method: 'POST', access_token: TOKEN, proof: `proof-${asks.length}`
      };
    }
  }, {apiVersion: '67.0'}, {
    sleep: async (ms) => {
      waits.push(ms);
    },
    fetchImpl: async (url, init) => {
      sent.push({url, ...init});
      const answer = answers.length > 1 ? answers.shift() : answers[0];
      if (typeof answer === 'string') {
        throw Object.assign(new TypeError('fetch failed'), {cause: {code: answer}});
      }
      return new Response(answer[1], {status: answer[0]});
    },
    ...seams
  });
  return {...reads, asks, sent, waits};
}

const fault = (text) => [500, `<soapenv:Fault><faultcode>sf:X</faultcode><faultstring>${text}</faultstring></soapenv:Fault>`];
const STARTED = [200, '<result><done>false</done><id>09S1</id><state>Queued</state></result>'];
const PENDING = [200, '<result><done>false</done><status>Pending</status><zipFile xsi:nil="true"/></result>'];

describe('a SOAP read', () => {
  it('carries the token and the proof in the envelope, escaped, and in no header', async () => {
    const {describe: read, sent, asks} = soap([[200, '<result></result>']]);
    await read();
    assert.deepEqual(asks, [{operation: 'metadata_read'}]);
    assert.match(sent[0].body, /<m:SessionHeader><m:sessionId>00Dxx!&lt;token&gt;&amp;<\/m:sessionId><\/m:SessionHeader>/);
    assert.match(sent[0].body, /<m:DpopProofHeader><m:proof>proof-1<\/m:proof><\/m:DpopProofHeader>/);
    assert.deepEqual(sent[0].headers, {'Content-Type': 'text/xml; charset=UTF-8', SOAPAction: '""'});
    assert.equal(sent[0].redirect, 'manual');
  });

  it('asks for a new token when the session ended, which this API says in a fault', async () => {
    const {list, asks} = soap([fault('INVALID_SESSION_ID: gone'), [200, '<result><fullName>A</fullName></result>']]);
    assert.equal((await list('ApexClass')).length, 1);
    assert.deepEqual(asks.map((ask) => ask.token_refused), [undefined, true]);
  });

  it('takes any other fault for the answer, in Salesforce\'s words', async () => {
    const {list, sent} = soap([fault('INVALID_TYPE: Unknown\n type &apos;X&apos;')]);
    await assert.rejects(() => list('X'), {message: 'INVALID_TYPE: Unknown type \'X\''});
    assert.equal(sent.length, 1);
  });

  it('is made again over a connection that was lost', async () => {
    const {list, sent} = soap(['ECONNRESET', [200, '<listMetadataResponse/>']]);
    assert.deepEqual(await list('ApexClass'), []);
    assert.equal(sent.length, 2);
  });

  it('is one of four calls, none of which changes the org', () => {
    const source = readFileSync('lib/metadata-soap.mjs', 'utf8');
    const calls = [...source.matchAll(/`<m:(\w+)>(?=<m:(?:asOfVersion|queries|retrieveRequest|asyncProcessId)>)/g)].map(([, name]) => name);
    assert.deepEqual(calls.sort(), ['checkRetrieveStatus', 'describeMetadata', 'listMetadata', 'retrieve']);
    assert.doesNotMatch(source, /<m:(?:deploy|create|update|upsert|delete|rename|cancelDeploy)\w*>/);
  });
});

describe('what the org has', () => {
  it('is read with its children and whether it is kept in folders', async () => {
    const {describe: read, sent} = soap([[200, '<result><metadataObjects><childXmlNames>CustomField</childXmlNames>' +
      '<childXmlNames>Index</childXmlNames><inFolder>false</inFolder><xmlName>CustomObject</xmlName></metadataObjects>' +
      '<metadataObjects><inFolder>true</inFolder><xmlName>Report</xmlName></metadataObjects></result>']]);
    assert.deepEqual(await read(), [
      {name: 'CustomObject', inFolder: false, children: ['CustomField', 'Index']},
      {name: 'Report', inFolder: true, children: []}
    ]);
    assert.match(sent[0].body, /<m:asOfVersion>67\.0<\/m:asOfVersion>/);
  });

  it('is listed by its names as they are, folder before type', async () => {
    const {list, sent} = soap([[200, '<result><fullName>A &amp; B&#39;s</fullName><manageableState>unmanaged</manageableState>' +
      '<namespacePrefix></namespacePrefix></result>']]);
    assert.deepEqual(await list('Report', 'R&D'), [{fullName: 'A & B\'s', namespacePrefix: '', manageableState: 'unmanaged'}]);
    assert.match(sent[0].body, /<m:queries><m:folder>R&amp;D<\/m:folder><m:type>Report<\/m:type><\/m:queries>/);
  });
});

describe('a retrieve', () => {
  it('waits until it is done, longer each time, and answers the zip', async () => {
    const zip = Buffer.from([0x50, 0x4b, 3, 4, 0, 255]);
    const {retrieve, sent, waits} = soap([STARTED, ...Array(6).fill(PENDING), [200, '<result><done>true</done>' +
      '<messages><fileName>p</fileName><problem>Entity cannot be found</problem></messages><messages><problem xsi:nil="true"/></messages>' +
      `<status>Succeeded</status><zipFile>${zip.toString('base64')}</zipFile></result>`]]);
    assert.deepEqual(await retrieve([{name: 'Report', members: ['F', 'F/A&B']}]), {zip, problems: ['Entity cannot be found']});
    assert.match(sent[0].body, new RegExp('<m:unpackaged><m:types><m:members>F</m:members><m:members>F/A&amp;B</m:members>' +
      '<m:name>Report</m:name></m:types><m:version>67.0</m:version></m:unpackaged>'));
    assert.match(sent[1].body, /<m:asyncProcessId>09S1<\/m:asyncProcessId><m:includeZip>true<\/m:includeZip>/);
    assert.deepEqual(waits, [2000, 3000, 4500, 6750, 10_000, 10_000, 10_000]);
  });

  it('fails with the org\'s reason', async () => {
    const {retrieve} = soap([STARTED, [200, '<result><done>true</done><errorMessage>LIMIT_EXCEEDED: Too many files</errorMessage>' +
      '<status>Failed</status><zipFile xsi:nil="true"/></result>']]);
    await assert.rejects(() => retrieve([{name: 'A', members: ['B']}]), {message: 'LIMIT_EXCEEDED: Too many files'});
  });

  it('is read again after a reading that failed, and given up on after five in a row', async () => {
    const DONE = [200, '<result><done>true</done><status>Succeeded</status><zipFile>AAAA</zipFile></result>'];
    const failed = fault('UNKNOWN_EXCEPTION: Try again');
    const four = Array(4).fill(failed);
    const {retrieve, waits} = soap([STARTED, ...four, PENDING, ...four, DONE]);
    assert.equal((await retrieve([{name: 'A', members: ['B']}])).zip.length, 3);
    assert.deepEqual(waits, [2000, ...Array(9).fill(10_000)]);

    const lost = soap([STARTED, ...four, failed, DONE]);
    await assert.rejects(() => lost.retrieve([{name: 'A', members: ['B']}]),
      {message: 'The retrieve could not be read 5 times in a row: UNKNOWN_EXCEPTION: Try again'});
  });

  it('ends at once when Malyavi declines a reading', async () => {
    let asks = 0;
    const {retrieve} = metadataSoap({
      ask: async () => {
        asks += 1;
        if (asks > 1) {
          throw new MalyaviRefusal('No.', {isFinal: true});
        }
        return {url: 'https://example.my.salesforce.com/services/Soap/m/68.0', method: 'POST', access_token: TOKEN, proof: 'p'};
      }
    }, {apiVersion: '67.0'}, {
      sleep: async () => {
      },
      fetchImpl: async () => new Response(STARTED[1])
    });
    await assert.rejects(() => retrieve([{name: 'A', members: ['B']}]), MalyaviRefusal);
    assert.equal(asks, 2);
  });

  it('is given up on after two hours', async () => {
    let clock = 0;
    const {retrieve} = soap([STARTED, PENDING], {now: () => (clock += 30 * 60_000)});
    await assert.rejects(() => retrieve([{name: 'A', members: ['B']}]), /had not finished the retrieve after 120 minutes/);
  });
});
