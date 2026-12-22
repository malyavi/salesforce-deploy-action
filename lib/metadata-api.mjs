import {randomUUID}            from 'node:crypto';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir}                from 'node:os';
import {join, resolve}         from 'node:path';
import {run}                   from './exec.mjs';
import {OPERATION}             from './malyavi.mjs';

/**
 * The Metadata REST API, called directly: starting a deployment, promoting a
 * validation, reading either and cancelling it, each request with a token and
 * a proof Malyavi answered for it alone.
 *
 * The Salesforce CLI is not known to send proofs, so a run connected through
 * Malyavi makes these calls itself and leaves the CLI the work that needs no
 * org.
 *
 * **A request that starts something is made once.** Its answer is the only
 * place the new deployment's id is given, so when the answer is lost there is
 * no telling from here whether the org took the request, and making it again
 * could deploy one push twice. It is repeated only when the org cannot have
 * taken it: no connection was made, or the org refused the proof.
 */

/** Tries at one request before its failure is the answer. */
const MAX_TRIES = 3;

/** How long a read or a cancel may take. */
const READ_TIMEOUT_MS = 60_000;

/**
 * How long a request that starts a deployment may take: past the life of its
 * proof, so Salesforce's refusal is what ends a slow upload.
 */
const START_TIMEOUT_MS = 10 * 60_000;

/** Failures from before a connection existed, when nothing can have been received. */
const NEVER_SENT = new Set(['EAI_AGAIN', 'ECONNREFUSED', 'ENOTFOUND', 'UND_ERR_CONNECT_TIMEOUT']);

/** What a nonce may hold for Malyavi to take it back. */
const NONCE = /^[\x21\x23-\x5b\x5d-\x7e]{1,512}$/;

/** Characters of an answer quoted in a failure. */
const MAX_EXCERPT = 600;

/**
 * The options a deployment is started with: what the CLI sends for
 * `sf project deploy start`, or for `validate` when nothing is to be saved.
 *
 * @param {{ testLevel: string, tests: string[], checkOnly: boolean }} ran The tests to run, and whether this is a check alone
 * @return {object} The deployment's options
 */
export function deployOptionsFor({testLevel, tests, checkOnly}) {
  return {
    rollbackOnError: true,
    ignoreWarnings: false,
    singlePackage: true,
    testLevel,
    ...(testLevel === 'RunSpecifiedTests' ? {runTests: tests} : {}),
    checkOnly: Boolean(checkOnly)
  };
}

/**
 * The body that starts a deployment: its options as JSON, then the package.
 *
 * @param {object} deployOptions The deployment's options
 * @param {Buffer} zip The package
 * @return {{ body: Buffer, type: string }} The body and its content type
 */
export function multipart(deployOptions, zip) {
  const boundary = `malyavi-${randomUUID()}`;
  const head = [
    `--${boundary}`,
    'Content-Disposition: form-data; name="json"',
    'Content-Type: application/json',
    '',
    JSON.stringify({deployOptions}),
    `--${boundary}`,
    'Content-Disposition: form-data; name="file"; filename="package.zip"',
    'Content-Type: application/zip',
    '',
    ''
  ].join('\r\n');
  return {
    body: Buffer.concat([Buffer.from(head), zip, Buffer.from(`\r\n--${boundary}--\r\n`)]),
    type: `multipart/form-data; boundary=${boundary}`
  };
}

/**
 * Zips a metadata-format directory, with `package.xml` at the root.
 *
 * @param {string} dir The directory
 * @return {Promise<Buffer>} The zip
 */
export async function zipPackage(dir) {
  const scratch = await mkdtemp(join(resolve(process.env.RUNNER_TEMP || tmpdir()), 'malyavi-package-'));
  try {
    const path = join(scratch, 'package.zip');
    await run('zip', ['-q', '-r', '-X', '-D', path, '.'], {cwd: dir, echo: false});
    return await readFile(path);
  } finally {
    await rm(scratch, {recursive: true, force: true});
  }
}

/**
 * Requests to the org, each sent with a token and a proof asked for it alone.
 *
 * The REST calls below and the SOAP reads of an import (`metadata-soap.mjs`)
 * go through here, so a refused proof, a stale nonce and a lost connection are
 * dealt with once. They differ in where the token goes and in how a refusal
 * looks, which is what `compose` and `isProofRefused` say.
 *
 * @param {{ ask: (operation: string, details?: object) => Promise<object> }} client Malyavi, from `malyaviClient`
 * @param {{ fetchImpl?: typeof fetch, sleep?: (ms: number) => Promise<void> }} [seams] The network and the clock, for a test
 * @return {(operation: string, request: object) => Promise<{ status: number, json: any, text: string }>} Sends one request
 */
export function signedRequests(client, seams = {}) {
  const {fetchImpl = fetch, sleep = (ms) => new Promise((done) => setTimeout(done, ms))} = seams;

  // The last nonce Salesforce answered with. It goes into the next proof, and
  // only the side that sends the request ever sees it.
  let nonce = null;

  /**
   * Sends one request, asking for a new proof before every try: a proof is
   * good for one request, and for less than five minutes.
   *
   * @param {string} operation The operation, which decides the method and the address
   * @param {{ deploymentId?: string, query?: string, body?: Buffer|string, type?: string, timeoutMs?: number, isRepeatable?: boolean, compose?: (signed: object) => { headers: object, body: string }, isProofRefused?: (answer: { status: number, text: string }) => boolean }} request
   *        The rest of the request; `isRepeatable` is false for one that must not be made twice, `compose` writes
   *        the headers and the body from the token and the proof, and `isProofRefused` tells that refusal from others
   * @return {Promise<{ status: number, json: any, text: string }>} Salesforce's answer
   * @throws {Error} When Malyavi refused, or no answer came
   */
  async function send(operation, request) {
    const {
      deploymentId,
      query = '',
      timeoutMs = READ_TIMEOUT_MS,
      isRepeatable = true,
      compose = (signed) => restRequest(signed, request),
      isProofRefused = ({status}) => status === 401
    } = request;
    let isTokenRefused = false;

    for (let attempt = 1; ; attempt += 1) {
      const signed = await client.ask(operation, {
        ...(deploymentId ? {deployment_id: deploymentId} : {}),
        ...(nonce ? {nonce} : {}),
        ...(isTokenRefused ? {token_refused: true} : {})
      });

      let answer;
      try {
        const response = await fetchImpl(`${signed.url}${query}`, {
          method: signed.method,
          ...compose(signed),
          // A redirect would carry the token to an address nobody signed for.
          redirect: 'manual',
          signal: AbortSignal.timeout(timeoutMs)
        });
        answer = {
          status: response.status,
          offered: response.headers.get('dpop-nonce'),
          text: (await response.text()).split(signed.access_token).join('***')
        };
      } catch (thrown) {
        const reason = thrown.cause?.code ?? thrown.message;
        const isHarmless = isRepeatable || NEVER_SENT.has(thrown.cause?.code);
        if (attempt < MAX_TRIES && isHarmless) {
          console.log(`The connection to Salesforce failed (${reason}); trying again with a new proof.`);
          await sleep(2000 * attempt);
          continue;
        }
        throw new Error(isHarmless
          ? `The connection to Salesforce failed: ${reason}.`
          : unknownOutcome(`The connection to Salesforce was lost before it answered (${reason}).`));
      }

      const isNewNonce = Boolean(answer.offered) && answer.offered !== nonce && NONCE.test(answer.offered);
      if (isNewNonce) {
        nonce = answer.offered;
      }
      if (!isProofRefused(answer) || attempt >= MAX_TRIES) {
        return {status: answer.status, text: answer.text, json: parsed(answer.text)};
      }
      // A refusal with a new nonce asks for a proof that carries it. One
      // without is about the token or a proof that ran out, so the token is
      // renewed and the nonce, which may be what was stale, is let go.
      isTokenRefused = !isNewNonce;
      nonce = isNewNonce ? nonce : null;
      console.log('Salesforce refused the proof; asking for a new one.');
    }
  }

  return send;
}

/**
 * A REST request's headers and body: the token and the proof are headers.
 *
 * @param {{ access_token: string, proof: string }} signed What Malyavi answered
 * @param {{ body?: Buffer|string, type?: string }} request The body and its content type
 * @return {{ headers: object, body: Buffer|string|undefined }} Both, as `fetch` takes them
 */
function restRequest(signed, {body, type}) {
  return {
    headers: {
      Accept: 'application/json',
      Authorization: `DPoP ${signed.access_token}`,
      DPoP: signed.proof,
      ...(type ? {'Content-Type': type} : {})
    },
    body
  };
}

/**
 * The four calls, over a client that has each one signed.
 *
 * @param {{ ask: (operation: string, details?: object) => Promise<object> }} client Malyavi, from `malyaviClient`
 * @param {{ fetchImpl?: typeof fetch, sleep?: (ms: number) => Promise<void> }} [seams] The network and the clock, for a test
 * @return {{ start: Function, quickDeploy: Function, status: Function, cancel: Function }} The calls
 */
export function metadataApi(client, seams = {}) {
  const send = signedRequests(client, seams);

  return {
    /**
     * Starts a deployment.
     *
     * @param {Buffer} zip The package, already built, so the proof's life is the upload's alone
     * @param {{ testLevel: string, tests: string[], checkOnly: boolean }} ran The tests to run, and whether this is a check alone
     * @return {Promise<string>} The deployment's id
     * @throws {Error} When it was not started, or may have been and its id was lost
     */
    async start(zip, ran) {
      const {body, type} = multipart(deployOptionsFor(ran), zip);
      const answer = await send(OPERATION.START, {body, type, timeoutMs: START_TIMEOUT_MS, isRepeatable: false});
      if (isRefusal(answer)) {
        throw new Error(`Salesforce did not start the deployment: ${reasonIn(answer)}`);
      }
      return startedId(answer);
    },

    /**
     * Promotes a validation: the org deploys the package it already checked,
     * without running the tests again.
     *
     * A refusal is answered rather than thrown, because the run has another way
     * to go on. **Only an answer that says no is one.** A lost answer, or a
     * failure of the org's own, may come after the deployment began, and the
     * caller would deploy the same change a second time beside it.
     *
     * @param {string} validationId The validation's id
     * @return {Promise<{ id: string }|{ refused: string }>} The new deployment's id, or why the org would not
     * @throws {Error} When it may have started and its id was lost
     */
    async quickDeploy(validationId) {
      const answer = await send(OPERATION.QUICK_DEPLOY, {
        body: JSON.stringify({validatedDeployRequestId: validationId}),
        type: 'application/json',
        timeoutMs: START_TIMEOUT_MS,
        isRepeatable: false
      });
      return isRefusal(answer) ? {refused: reasonIn(answer)} : {id: startedId(answer, validationId)};
    },

    /**
     * Reads a deployment, once.
     *
     * @param {string} deploymentId The deployment
     * @param {{ withDetails?: boolean }} [options] Whether to read the failures and the test results as well
     * @return {Promise<object>} The deployment's result
     * @throws {Error} When it could not be read
     */
    async status(deploymentId, {withDetails = false} = {}) {
      const answer = await send(OPERATION.STATUS, {deploymentId, query: withDetails ? '?includeDetails=true' : ''});
      const result = answer.json?.deployResult;
      if (answer.status >= 300 || !result) {
        throw new Error(`Salesforce did not answer the status: ${reasonIn(answer)}`);
      }
      return result;
    },

    /**
     * Asks the org to stop a deployment.
     *
     * @param {string} deploymentId The deployment
     * @return {Promise<void>}
     * @throws {Error} When the org did not take the request
     */
    async cancel(deploymentId) {
      const answer = await send(OPERATION.CANCEL, {
        deploymentId,
        body: JSON.stringify({deployResult: {status: 'Canceling'}}),
        type: 'application/json'
      });
      if (answer.status >= 300) {
        throw new Error(`Salesforce did not take the cancellation: ${reasonIn(answer)}`);
      }
    }
  };
}

/**
 * Whether an answer says that nothing was started.
 *
 * @param {{ status: number }} answer The answer
 * @return {boolean} False for a success, and for a failure of the server's own, which says nothing either way
 */
function isRefusal({status}) {
  return status >= 300 && status < 500;
}

/**
 * The id of the deployment an answer says was started.
 *
 * @param {{ status: number, json: any, text: string }} answer The answer, no refusal
 * @param {string} [validationId] The validation being promoted, whose id is not the new deployment's
 * @return {string} The id
 * @throws {Error} When the answer names none
 */
function startedId(answer, validationId) {
  const id = answer.json?.id ?? answer.json?.deployResult?.id;
  if (answer.status >= 300 || !id || id === validationId) {
    throw new Error(unknownOutcome(`Salesforce did not say whether the deployment started: ${reasonIn(answer)}.`));
  }
  return id;
}

/**
 * What to say of a request that may have started a deployment nobody here can
 * name.
 *
 * @param {string} what What happened
 * @return {string} The sentence, and what to do about it
 */
function unknownOutcome(what) {
  return `${what} The deployment may be running in the org, so it was not sent again. Look at Deployment Status in ` +
    'Setup, and run this job again once nothing is running there.';
}

/**
 * Salesforce's own reason in an answer that is not the one hoped for.
 *
 * @param {{ status: number, json: any, text: string }} answer The answer
 * @return {string} One line
 */
function reasonIn({status, json, text}) {
  const [first] = [json].flat();
  const reason = first?.message ? `${first.errorCode ?? 'ERROR'}: ${first.message}` : text;
  return `${status} ${String(reason).replace(/\s+/g, ' ').trim().slice(0, MAX_EXCERPT)}`.trim();
}

/**
 * Text as JSON, or null.
 *
 * @param {string} text The text
 * @return {any} The value
 */
function parsed(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
