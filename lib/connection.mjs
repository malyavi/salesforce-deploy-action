import {getState, printVerbatim}                                                         from './core.mjs';
import {assemblePackage}                                                                 from './delta.mjs';
import {normalized, renderDeployResult}                                                  from './deploy-result.mjs';
import {existingMembers, FOLDER_SCOPED_TYPES}                                            from './destructive.mjs';
import {withholdFromCommands}                                                            from './exec.mjs';
import {flowVersions}                                                                    from './flows.mjs';
import {JOB_SECRETS, malyaviClient, MalyaviRefusal, OPERATION}                           from './malyavi.mjs';
import {metadataApi, zipPackage}                                                         from './metadata-api.mjs';
import {followDeployment}                                                                from './poll.mjs';
import {startedDeployment, verifyValidation}                                             from './quick-deploy.mjs';
import {authenticate, clearActiveDeployment, deploy, registerActiveDeployment, teardown} from './salesforce.mjs';

/**
 * The two ways a run reaches the org, behind one set of calls, so that
 * everything decided around them — the delta, the pruning, the test level, the
 * validation to promote, the anchor — is decided once and comes out the same.
 *
 *  - **With a credential**: the Salesforce CLI logs in and makes every call.
 *  - **Through Malyavi**: the CLI only builds the package, and every call to
 *    the org is made here with a token and a proof Malyavi answered for it.
 *
 * @typedef {object} Connection
 * @property {() => Promise<void>} connect Logs in, or makes sure the run can ask to be let in
 * @property {(typeName: string) => Promise<Set<string>|null>} listMembers A type's components in the org, or null when they cannot be listed
 * @property {(names: string[]) => Promise<Map<string, object>|null>} flowVersions Flows' versions in the org, or null when they cannot be read
 * @property {(validationId: string) => Promise<string|null>} verifyValidation Why the org would not honour a validation, or null when it would
 * @property {(validationId: string) => Promise<{ output: string, deployId: string }|null>} promote Quick deploys a validation; null when the org refused before anything started
 * @property {(scope: object, ran: object) => Promise<{ output: string, deployId: string }>} deploy Runs the deployment
 * @property {() => Promise<void>} teardown Cancels what is still running and leaves nothing behind; never throws
 */

/** Flow names one lookup takes. */
const FLOWS_PER_LOOKUP = 100;

/**
 * The connection a configuration asks for.
 *
 * @param {object} config Resolved configuration
 * @return {Connection} The connection
 */
export function connectionFor(config) {
  return config.malyavi ? malyaviConnection(config) : cliConnection(config);
}

/**
 * A run with a credential of its own.
 *
 * @param {object} config Resolved configuration
 * @return {Connection} The connection
 */
export function cliConnection(config) {
  const {orgAlias, keyPath} = config;

  /**
   * Runs one deployment through the CLI, on record while it is in flight.
   *
   * @param {string[]} args Arguments after the verb
   * @param {{ verb: string, promotedFrom?: string }} options The verb, and the validation a quick deploy promotes
   * @return {Promise<{ output: string, deployId: string }>} The transcript and the id
   */
  async function send(args, options) {
    try {
      return await deploy(args, {
        ...options,
        orgAlias,
        waitMinutes: config.waitMinutes,
        intervalSeconds: config.pollInterval,
        onJobId: (jobId) => registerActiveDeployment(jobId, orgAlias)
      });
    } finally {
      await clearActiveDeployment();
    }
  }

  return {
    connect: () => authenticate(config),
    listMembers: (typeName) => existingMembers(typeName, orgAlias),
    flowVersions: (names) => flowVersions(names, orgAlias),
    verifyValidation: (validationId) => verifyValidation(validationId, orgAlias),

    async promote(validationId) {
      try {
        return await send(['--job-id', validationId], {verb: 'quick', promotedFrom: validationId});
      } catch (thrown) {
        if (startedDeployment(thrown.output ?? thrown.message, validationId)) {
          throw thrown;
        }
        return null;
      }
    },

    deploy: (scope, ran) => send([
      ...scope.args,
      '--test-level', ran.testLevel,
      ...ran.tests.flatMap((name) => ['--tests', name])
    ], {
      // `validate` is check-only: it runs the same tests and saves nothing.
      verb: config.checkOnly ? 'validate' : 'start'
    }),

    teardown: () => teardown({orgAlias, keyPath})
  };
}

/**
 * A run whose every request to the org is signed by Malyavi.
 *
 * There is no session to end: the token is the org's own connection to
 * Malyavi, shared with everything else that uses it, so nothing here logs out
 * or revokes. It is held in memory, masked, and gone with the process.
 *
 * @param {object} config Resolved configuration
 * @param {{ client?: object, api?: object }} [seams] Malyavi and the Metadata API, for a test
 * @return {Connection} The connection
 */
export function malyaviConnection(config, seams = {}) {
  // Before any command runs: the CLI reads the repository's project file,
  // which can name an environment variable to copy into the package.
  withholdFromCommands(JOB_SECRETS);

  const client = seams.client ?? malyaviClient(config.malyavi);
  const api = seams.api ?? metadataApi(client);

  /** The request that starts a deployment while it is on its way, for a cancellation that arrives before its answer. */
  let starting = null;

  /**
   * Cancels a deployment, and forgets it once the org has taken the request.
   * One that could not be cancelled stays on record, for the cleanup step to
   * try again.
   *
   * @param {string} jobId The deployment
   * @return {Promise<boolean>} Whether the org took the request
   */
  async function cancel(jobId) {
    console.log(`Cancelling Salesforce deployment ${jobId}…`);
    try {
      await api.cancel(jobId);
      await clearActiveDeployment();
      console.log(`Requested cancellation of ${jobId}.`);
      return true;
    } catch (thrown) {
      console.warn(`Could not cancel deployment ${jobId}: ${thrown.message}`);
      return false;
    }
  }

  /**
   * Makes the request that starts a deployment, and puts the deployment on
   * record the moment its id is known.
   *
   * @param {Promise<{ id?: string, refused?: string }>} request The request, on its way
   * @return {Promise<{ id?: string, refused?: string }>} Its answer
   */
  function started(request) {
    starting = request.then(async (answer) => {
      if (answer.id) {
        await registerActiveDeployment(answer.id, config.orgAlias);
      }
      return answer;
    });
    return starting;
  }

  /**
   * Follows a deployment to its end and prints the org's account of it.
   *
   * @param {string} jobId The deployment
   * @return {Promise<{ output: string, deployId: string }>} The transcript and the id
   * @throws {Error} When it was not followed to its end or did not succeed
   */
  async function follow(jobId) {
    console.log(`Deployment ${jobId} started.`);
    let status;
    try {
      status = await followDeployment(jobId, {
        orgAlias: config.orgAlias,
        waitMinutes: config.waitMinutes,
        intervalSeconds: config.pollInterval,
        read: (id) => api.status(id)
      });
    } catch (thrown) {
      // Nobody is watching it any more, and a deployment left running holds
      // the org's deployment lock against every run behind this one.
      const isCancelling = await cancel(jobId);
      throw thrown instanceof MalyaviRefusal ? refusedAfterStart(thrown, jobId, isCancelling) : thrown;
    }
    await clearActiveDeployment();

    const output = renderDeployResult(await detailed(jobId, status));
    printVerbatim(output);
    if (status.status !== 'Succeeded') {
      throw Object.assign(new Error(`Deployment ${jobId} ended ${status.status}.`), {output});
    }
    return {output, deployId: jobId};
  }

  /**
   * A finished deployment with its failures and test results.
   *
   * @param {string} jobId The deployment
   * @param {object} status Its last status, which is the answer when no more can be read
   * @return {Promise<object>} The result
   */
  async function detailed(jobId, status) {
    try {
      return normalized(await api.status(jobId, {withDetails: true}));
    } catch (thrown) {
      console.log(`Could not read the deployment report for ${jobId}: ${thrown.message}`);
      return normalized(status);
    }
  }

  return {
    async connect() {
      client.requireIdentity();
      console.log(`Reaching org ${config.malyavi.orgId} through Malyavi (${config.malyavi.stage}).`);
    },

    async listMembers(typeName) {
      if (FOLDER_SCOPED_TYPES.has(typeName)) {
        console.log(`${typeName} is folder-scoped and cannot be listed without one; keeping its deletions.`);
        return null;
      }
      const answer = await unlessDeclined(
        () => client.ask(OPERATION.COMPONENTS, {type: typeName}),
        `Could not list ${typeName} in the org; keeping its deletions.`
      );
      return Array.isArray(answer?.components) ? new Set(answer.components) : null;
    },

    async flowVersions(names) {
      const found = new Map();
      for (let from = 0; from < names.length; from += FLOWS_PER_LOOKUP) {
        const answer = await unlessDeclined(
          () => client.ask(OPERATION.FLOW_VERSIONS, {flows: names.slice(from, from + FLOWS_PER_LOOKUP)}),
          'Could not look up the deleted flows in the org; keeping their deletions.'
        );
        if (!answer?.flows) {
          return null;
        }
        for (const [name, {versions, active}] of Object.entries(answer.flows)) {
          found.set(name, {versions, active});
        }
      }
      return found;
    },

    verifyValidation: (validationId) => verifyValidation(validationId, config.orgAlias, {
      report: async (id) => {
        const result = await unlessDeclined(() => api.status(id), `Could not read validation ${id}.`);
        return result && {result};
      }
    }),

    async promote(validationId) {
      try {
        const {id, refused} = await started(api.quickDeploy(validationId));
        if (refused) {
          console.log(`Salesforce would not promote ${validationId}: ${refused}`);
          return null;
        }
        return await follow(id);
      } catch (thrown) {
        throw asRunFailure(thrown);
      }
    },

    async deploy(scope, ran) {
      try {
        // Built before the proof is asked for, so a long build costs the
        // upload none of the few minutes a proof lasts.
        const zip = await zipPackage(await assemblePackage(scope.delta, config));
        console.log(
          `Sending the package to the org (${Math.ceil(zip.length / 1024)} KB)${config.checkOnly ? ', check-only' : ''}.`
        );
        const {id} = await started(api.start(zip, {...ran, checkOnly: config.checkOnly}).then((id) => ({id})));
        return await follow(id);
      } catch (thrown) {
        throw asRunFailure(thrown);
      }
    },

    async teardown() {
      await starting?.catch(() => {
      });
      const jobId = getState('activeJobId');
      if (jobId) {
        await cancel(jobId);
      }
    }
  };
}

/**
 * A refusal that came while a deployment was running. Malyavi's sentence alone
 * would read as if nothing had been deployed, and the org may yet finish it.
 *
 * @param {MalyaviRefusal} refusal The refusal
 * @param {string} jobId The deployment that had started
 * @param {boolean} isCancelling Whether the org took the request to cancel it
 * @return {MalyaviRefusal} The refusal, saying so, with the deployment's id as `deployId`
 */
function refusedAfterStart(refusal, jobId, isCancelling) {
  const {message, code, isFinal, retryAfterSeconds} = refusal;
  const outcome = isCancelling
    ? 'Its cancellation was requested, but it may have finished first'
    : 'It could not be cancelled, so it may still finish';
  return Object.assign(new MalyaviRefusal(
    `${message} Deployment ${jobId} had already started in the org. ${outcome}: look at Deployment Status in Setup.`,
    {code, isFinal, retryAfterSeconds}
  ), {deployId: jobId});
}

/**
 * Marks a failure as one of the run rather than of this code: its message is
 * enough, without a stack trace.
 *
 * @param {Error} thrown The failure
 * @return {Error} The same failure
 */
function asRunFailure(thrown) {
  thrown.exitCode ??= 1;
  return thrown;
}

/**
 * A question about the org that a run can go on without an answer to.
 *
 * It fails open, as the CLI's do, for a question the org or Malyavi could not
 * answer. One Malyavi *declined* — the repository is not registered, the
 * workflow is not its own — is thrown: the deployment would be declined too,
 * and this says why before anything is built.
 *
 * @param {() => Promise<object>} ask The question
 * @param {string} consequence What not knowing means, for the log
 * @return {Promise<object|null>} The answer, or null
 * @throws {MalyaviRefusal} When Malyavi declined
 */
async function unlessDeclined(ask, consequence) {
  try {
    return await ask();
  } catch (thrown) {
    if (thrown instanceof MalyaviRefusal && thrown.isFinal && thrown.code !== 'invalid_request') {
      throw thrown;
    }
    console.log(`${consequence} ${thrown.message}`);
    return null;
  }
}
