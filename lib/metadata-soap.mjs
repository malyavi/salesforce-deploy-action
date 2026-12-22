import {signedRequests}            from './metadata-api.mjs';
import {MalyaviRefusal, OPERATION} from './malyavi.mjs';
import {MAX_READ_FAILURES}         from './poll.mjs';

/**
 * The SOAP Metadata API's reads, called directly: the types an org has, the
 * components of one and a retrieve of some, each request with a token and a
 * proof Malyavi answered for it alone.
 *
 * **Only reads are written here, and that matters more than it looks.** Every
 * operation of this API has the same address, so a proof for one is good for
 * all of them, a deployment included. Malyavi gives such a proof to the
 * published import workflow alone, on the word that this is what it sends.
 *
 * Read with regular expressions, like the manifests: the answers are machine
 * generated, and an XML library is a dependency the action would have to bundle.
 */

const NAMESPACE = 'http://soap.sforce.com/2006/04/metadata';

/** How long a request may take. The last one of a retrieve brings the whole zip. */
const REQUEST_TIMEOUT_MS = 5 * 60_000;

/** The waits between two readings of a retrieve: short for a small one, never longer than the last. */
const FIRST_WAIT_MS = 2000;
const LONGEST_WAIT_MS = 10_000;

/** How long one type's retrieve is waited for. */
const RETRIEVE_MINUTES = 120;

/** Characters of an answer quoted in a failure. */
const MAX_EXCERPT = 600;

const ENTITIES = {amp: '&', lt: '<', gt: '>', quot: '"', apos: '\''};

/**
 * The reads, over a client that has each one signed.
 *
 * @param {{ ask: (operation: string, details?: object) => Promise<object> }} client Malyavi, from `malyaviClient`
 * @param {{ apiVersion: string }} options The API version types are described, listed and retrieved in
 * @param {{ fetchImpl?: typeof fetch, sleep?: (ms: number) => Promise<void>, now?: () => number }} [seams] The network and the clock, for a test
 * @return {{ describe: Function, list: Function, retrieve: Function, instanceUrl: () => string }} The reads
 */
export function metadataSoap(client, {apiVersion}, seams = {}) {
  const {sleep = (ms) => new Promise((done) => setTimeout(done, ms)), now = Date.now} = seams;
  const send = signedRequests(client, seams);
  let instanceUrl = '';

  /**
   * One call and its answer.
   *
   * @param {string} body The call, as the envelope's body holds it
   * @return {Promise<string>} The answer's XML
   * @throws {Error} With Salesforce's own reason, when it refused
   */
  async function call(body) {
    const answer = await send(OPERATION.METADATA_READ, {
      timeoutMs: REQUEST_TIMEOUT_MS,
      compose: (signed) => {
        instanceUrl = new URL(signed.url).origin;
        return {
          headers: {'Content-Type': 'text/xml; charset=UTF-8', SOAPAction: '""'},
          body: envelope(signed, body)
        };
      },
      isProofRefused
    });
    if (answer.status !== 200) {
      throw new Error(faultIn(answer));
    }
    return answer.text;
  }

  return {
    /** The org's address, known once something was read from it. */
    instanceUrl: () => instanceUrl,

    /**
     * Every metadata type the org knows.
     *
     * @return {Promise<Array<{ name: string, inFolder: boolean, children: string[] }>>} The types
     * @throws {Error} When the org did not say
     */
    async describe() {
      const xml = await call(`<m:describeMetadata><m:asOfVersion>${apiVersion}</m:asOfVersion></m:describeMetadata>`);
      return elements(xml, 'metadataObjects').map((type) => ({
        name: textOf(type, 'xmlName'),
        inFolder: textOf(type, 'inFolder') === 'true',
        children: elements(type, 'childXmlNames').map(unescaped)
      }));
    },

    /**
     * The components of a type.
     *
     * @param {string} type The type
     * @param {string} [folder] The folder, for a type kept in folders
     * @return {Promise<Array<{ fullName: string, namespacePrefix: string, manageableState: string }>>} The components, a package's included
     * @throws {Error} When the type cannot be listed
     */
    async list(type, folder) {
      const query = (folder ? `<m:folder>${escaped(folder)}</m:folder>` : '') + `<m:type>${escaped(type)}</m:type>`;
      const xml = await call(
        `<m:listMetadata><m:queries>${query}</m:queries><m:asOfVersion>${apiVersion}</m:asOfVersion></m:listMetadata>`
      );
      return elements(xml, 'result').map((row) => ({
        fullName: textOf(row, 'fullName'),
        namespacePrefix: textOf(row, 'namespacePrefix'),
        manageableState: textOf(row, 'manageableState')
      })).filter(({fullName}) => fullName);
    },

    /**
     * Retrieves components, and waits for them.
     *
     * A reading that fails says nothing about the retrieve, which the org goes
     * on with, so it takes several in a row to give up, as for a deployment.
     *
     * @param {Array<{ name: string, members: string[] }>} types The components, by type
     * @return {Promise<{ zip: Buffer, problems: string[] }>} The zip, its files under `unpackaged/`, and what the org said it left out
     * @throws {Error} When the org refused the retrieve or did not finish it
     */
    async retrieve(types) {
      const started = await call(
        `<m:retrieve><m:retrieveRequest><m:apiVersion>${apiVersion}</m:apiVersion><m:unpackaged>${
          types.map(({name, members}) =>
            `<m:types>${members.map((member) => `<m:members>${escaped(member)}</m:members>`).join('')}` +
            `<m:name>${escaped(name)}</m:name></m:types>`).join('')
        }<m:version>${apiVersion}</m:version></m:unpackaged></m:retrieveRequest></m:retrieve>`
      );
      const id = textOf(started, 'id');
      if (!id) {
        throw new Error('Salesforce did not say which retrieve it started.');
      }

      const deadline = now() + RETRIEVE_MINUTES * 60_000;
      let failures = 0;
      for (let wait = FIRST_WAIT_MS; now() < deadline; wait = Math.min(wait * 1.5, LONGEST_WAIT_MS)) {
        await sleep(wait);
        let answer;
        try {
          answer = await call(
            `<m:checkRetrieveStatus><m:asyncProcessId>${escaped(id)}</m:asyncProcessId>` +
            '<m:includeZip>true</m:includeZip></m:checkRetrieveStatus>'
          );
          failures = 0;
        } catch (thrown) {
          // Malyavi's own, which it was already asked about for as long as it is worth.
          if (thrown instanceof MalyaviRefusal) {
            throw thrown;
          }
          failures += 1;
          console.log(`Could not read the retrieve ${id} (${failures} of ${MAX_READ_FAILURES}): ${thrown.message}`);
          if (failures >= MAX_READ_FAILURES) {
            throw new Error(`The retrieve could not be read ${failures} times in a row: ${thrown.message}`);
          }
          wait = LONGEST_WAIT_MS;
          continue;
        }
        const {rest, zip} = withoutZip(answer);
        if (textOf(rest, 'done') !== 'true') {
          continue;
        }
        const problems = elements(rest, 'messages').map((message) => oneLine(textOf(message, 'problem'))).filter(Boolean);
        if (textOf(rest, 'status') !== 'Succeeded' || !zip) {
          throw new Error(oneLine(textOf(rest, 'errorMessage')) || problems[0] || 'Salesforce did not say why.');
        }
        return {zip: Buffer.from(zip, 'base64'), problems};
      }
      throw new Error(`Salesforce had not finished the retrieve after ${RETRIEVE_MINUTES} minutes.`);
    }
  };
}

/**
 * A request, with the token and the proof in the envelope's header, which is
 * where this API reads them.
 *
 * @param {{ access_token: string, proof: string }} signed What Malyavi answered
 * @param {string} body The call
 * @return {string} The envelope
 */
function envelope(signed, body) {
  return '<?xml version="1.0" encoding="UTF-8"?>' +
    `<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:m="${NAMESPACE}">` +
    '<soapenv:Header>' +
    `<m:SessionHeader><m:sessionId>${escaped(signed.access_token)}</m:sessionId></m:SessionHeader>` +
    `<m:DpopProofHeader><m:proof>${escaped(signed.proof)}</m:proof></m:DpopProofHeader>` +
    `</soapenv:Header><soapenv:Body>${body}</soapenv:Body></soapenv:Envelope>`;
}

/**
 * Whether an answer refuses the token or the proof, rather than the call. This
 * API says so in a fault, whose status is that of any other fault.
 *
 * @param {{ status: number, text: string }} answer The answer
 * @return {boolean} True when a new proof may be taken
 */
function isProofRefused({status, text}) {
  return status === 401 || (status !== 200 && /INVALID_SESSION_ID|INVALID_AUTH_HEADER/.test(text));
}

/**
 * Salesforce's own reason in an answer that is not a success.
 *
 * @param {{ status: number, text: string }} answer The answer
 * @return {string} One line
 */
function faultIn({status, text}) {
  return oneLine(textOf(text, 'faultstring')) || `${status} ${oneLine(text)}`.trim();
}

/**
 * An answer apart from its zip, which is most of it and holds nothing to look for.
 *
 * @param {string} xml The answer
 * @return {{ rest: string, zip: string }} Both; the zip in base64, empty when there is none
 */
function withoutZip(xml) {
  const [open] = xml.match(/<(?:\w+:)?zipFile>/) ?? [];
  if (!open) {
    return {rest: xml, zip: ''};
  }
  const from = xml.indexOf(open);
  const to = xml.indexOf('</', from);
  return {rest: xml.slice(0, from) + xml.slice(to), zip: xml.slice(from + open.length, to)};
}

/**
 * What each element of a name holds, with or without a prefix.
 *
 * @param {string} xml The document
 * @param {string} name The element
 * @return {string[]} Their contents, as written
 */
function elements(xml, name) {
  return [...xml.matchAll(new RegExp(`<(?:\\w+:)?${name}>([\\s\\S]*?)</(?:\\w+:)?${name}>`, 'g'))].map(([, held]) => held);
}

/**
 * The text of the first element of a name.
 *
 * @param {string} xml The document
 * @param {string} name The element
 * @return {string} Its text, or an empty string
 */
function textOf(xml, name) {
  return unescaped(elements(xml, name)[0] ?? '').trim();
}

/**
 * Text as XML holds it.
 *
 * @param {string} text The text
 * @return {string} The same, escaped
 */
export function escaped(text) {
  return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Text out of XML.
 *
 * @param {string} text The text, escaped
 * @return {string} The same, as it was meant
 */
function unescaped(text) {
  return text.replace(/&(?:#(\d+)|#x([0-9a-fA-F]+)|(\w+));/g, (entity, decimal, hex, name) =>
    decimal || hex ? String.fromCodePoint(decimal ? Number(decimal) : Number.parseInt(hex, 16)) : ENTITIES[name] ?? entity);
}

/**
 * Text fit for one line of a log or a table.
 *
 * @param {string} text The text
 * @return {string} At most a few hundred characters of it
 */
function oneLine(text) {
  return text.replace(/\s+/g, ' ').trim().slice(0, MAX_EXCERPT);
}
