import {access, rm, writeFile}     from 'node:fs/promises';
import {getState, mask, saveState} from './core.mjs';
import {run}                       from './exec.mjs';
import {ConfigError}               from './inputs.mjs';
import {followDeployment}          from './poll.mjs';

/**
 * Talking to the org: logging in, running the deployment, and making sure the
 * credential and any unfinished job do not outlive the step.
 */

/** Salesforce deploy ids are 18 characters and start with the 0Af key prefix. */
export const DEPLOY_ID_PATTERN = /\b0Af[A-Za-z0-9]{15}\b/g;

/**
 * Normalises a private key into PEM text.
 *
 * Accepts a raw PEM or a base64-encoded one, because both are common ways to
 * paste a key into a repository secret — and a base64 blob pasted raw produces
 * an authentication failure that says nothing about the encoding.
 *
 * @param {string} key Raw PEM or base64-encoded private key
 * @return {string} PEM text with a trailing newline
 * @throws {ConfigError} When the value is neither
 */
export function toPem(key) {
  const pem = key.includes('-----BEGIN')
    ? key
    : Buffer.from(key.replace(/\s+/g, ''), 'base64').toString('utf8');

  if (!pem.includes('-----BEGIN')) {
    throw new ConfigError('The `jwt-key` input is not a PEM private key, raw or base64-encoded.');
  }
  return pem.endsWith('\n') ? pem : `${pem}\n`;
}

/**
 * Authenticates to the org and makes it the default for the rest of the step.
 *
 * Two ways in, because a repository has usually already chosen one: the JWT
 * bearer flow against a connected app, or an sfdx auth URL from
 * `sf org display --verbose`.
 *
 * @param {{ authUrl: string, jwtKey: string, username: string, instanceUrl: string, clientId: string, orgAlias: string, keyPath: string }} credentials Resolved credentials
 * @return {Promise<void>}
 */
export async function authenticate(credentials) {
  const {authUrl, jwtKey, username, instanceUrl, clientId, orgAlias, keyPath} = credentials;

  if (authUrl) {
    mask(authUrl);
    await writeFile(keyPath, authUrl.trim(), {mode: 0o600});
    await run('sf', ['org', 'login', 'sfdx-url', '--sfdx-url-file', keyPath, '--alias', orgAlias, '--set-default']);
    console.log(`Authenticated from an sfdx auth URL (${orgAlias})`);
    return;
  }

  // The consumer key is not a credential on its own, but keep it out of the
  // log so it stays redacted if it is ever moved into a secret.
  mask(clientId);
  await writeFile(keyPath, toPem(jwtKey), {mode: 0o600});

  await run('sf', [
    'org', 'login', 'jwt',
    '--client-id', clientId,
    '--jwt-key-file', keyPath,
    '--username', username,
    '--instance-url', instanceUrl,
    '--alias', orgAlias,
    '--set-default'
  ]);
  console.log(`Authenticated as ${username} at ${instanceUrl} (${orgAlias})`);
}

/**
 * Records the deployment now in flight, so that a cancelled job can still cancel
 * it in the org.
 *
 * A cancelled runner disappears; the org keeps validating for its full wait,
 * holding the deployment lock against every other run. The state is written to
 * the environment file so a later step of the same job can read it even though
 * this process is gone.
 *
 * @param {string} jobId Salesforce deployment job id
 * @param {string} orgAlias Org the deployment is running in
 * @return {Promise<void>}
 */
export async function registerActiveDeployment(jobId, orgAlias) {
  if (!jobId) {
    return;
  }
  await saveState('activeJobId', jobId);
  await saveState('activeOrgAlias', orgAlias);
}

/**
 * Clears the record once the deployment has finished one way or the other.
 *
 * @return {Promise<void>}
 */
export async function clearActiveDeployment() {
  await saveState('activeJobId', '');
  await saveState('activeOrgAlias', '');
}

/**
 * The CLI arguments that cancel a deployment in the org.
 *
 * `sf project deploy cancel` takes no `--no-prompt`, since it never asks
 * anything, and refuses an unknown flag before it reaches the org: with one
 * on it, every cancellation failed and a cancelled run left its deployment
 * running in the org, holding the org's deployment lock with nobody watching.
 *
 * @param {string} jobId Salesforce deployment job id
 * @param {string} orgAlias Org the deployment is running in
 * @return {string[]} The arguments to `sf`
 */
export function cancelCommand(jobId, orgAlias) {
  return ['project', 'deploy', 'cancel', '--job-id', jobId, '--target-org', orgAlias];
}

/**
 * Cancels a deployment in the org.
 *
 * Never throws: it runs while something else is already going wrong.
 *
 * @param {string} jobId Salesforce deployment job id
 * @param {string} orgAlias Org the deployment is running in
 * @return {Promise<void>}
 */
export async function cancelDeployment(jobId, orgAlias) {
  if (!jobId) {
    return;
  }
  console.log(`Cancelling Salesforce deployment ${jobId} on ${orgAlias}…`);
  try {
    await run('sf', cancelCommand(jobId, orgAlias));
    console.log(`Requested cancellation of ${jobId}.`);
  } catch (thrown) {
    console.warn(`Could not cancel deployment ${jobId}: ${thrown.message}`);
  }
}

/**
 * Removes the credential from the runner, cancels any unfinished deployment,
 * and revokes the session.
 *
 * Idempotent and never throws — it runs from the script's own `finally` and
 * again from a step with `if: always()`, and must not turn a green run red.
 *
 * The key file doubles as the "did we authenticate?" marker: it is absent when
 * the run never logged in, and absent again once a previous teardown finished,
 * so the logout is attempted exactly when there is a session to revoke.
 *
 * @param {{ orgAlias: string, keyPath: string }} options The org and the key file
 * @return {Promise<void>}
 */
export async function teardown({orgAlias, keyPath}) {
  try {
    const jobId = getState('activeJobId');
    const target = getState('activeOrgAlias') || orgAlias;
    if (jobId) {
      await cancelDeployment(jobId, target);
    }
  } catch {
    // Nothing in flight, or no state to read.
  } finally {
    await clearActiveDeployment();
  }

  const authenticated = await access(keyPath).then(() => true, () => false);
  if (!authenticated) {
    return;
  }

  await rm(keyPath, {force: true}).catch(() => {
  });
  await run('sf', ['org', 'logout', '--target-org', orgAlias, '--no-prompt']).catch(() => {
  });
}

/**
 * Runs a deployment, a validation or a quick deploy: starts it with `--async`,
 * follows it at the `poll-interval` pace, and prints the org's account of it
 * once it ends.
 *
 * Not the CLI's own `--wait`, which asks the org for the status once a second
 * and spends the org's daily API allowance doing it; see `lib/poll.mjs`.
 *
 * The id is read from the stream rather than from the final answer because the
 * point of having it is to cancel a run that never produces one. The transcript
 * returned, or carried by the failure as `output`, is the start's followed by
 * the report's, so a failing run's summary quotes the same component and test
 * failures the CLI printed when it waited itself.
 *
 * A quick deploy names the validation it promotes, and the CLI echoes that id
 * back; `promotedFrom` keeps it from being mistaken for the new deployment's.
 * One the org refuses fails at the start, before a new id is printed, which is
 * how `startedDeployment` tells a refusal from a verdict.
 *
 * @param {string[]} args Arguments after `sf project deploy <verb>`, without `--wait` or `--async`
 * @param {{ verb: string, orgAlias: string, waitMinutes: number, intervalSeconds: number, onJobId?: (jobId: string) => void, promotedFrom?: string }} options
 *        The verb to run, the org, how long to wait for it, the longest pause between two readings, a callback for the job id,
 *        and the validation's id when the verb is `quick`
 * @return {Promise<{ output: string, deployId: string }>} The CLI's output and the job id it reported
 * @throws {Error} Carrying `output`, when the CLI refused the run, the org did not succeed or the wait ran out —
 *         the last after cancelling the deployment
 */
export async function deploy(args, {verb, orgAlias, waitMinutes, intervalSeconds, onJobId, promotedFrom}) {
  let jobId;
  const announce = (id) => {
    if (id && !jobId) {
      jobId = id;
      onJobId?.(id);
    }
  };
  const started = await run('sf', ['project', 'deploy', verb, '--target-org', orgAlias, ...args, '--async'], {
    onStdout: (chunk, accumulated) => announce(newDeployId(accumulated, promotedFrom))
  });
  announce(newDeployId(started, promotedFrom));
  if (!jobId) {
    throw withOutput(new Error('The CLI started no deployment it named.'), started);
  }

  let status;
  try {
    status = await followDeployment(jobId, {orgAlias, waitMinutes, intervalSeconds});
  } catch (thrown) {
    // Nobody is watching it any more, and a deployment left running holds the
    // org's deployment lock against every run behind this one.
    await cancelDeployment(jobId, orgAlias);
    throw withOutput(thrown, started);
  }

  const output = started + await showReport(jobId, orgAlias);
  if (status.status !== 'Succeeded') {
    throw withOutput(new Error(`Deployment ${jobId} ended ${status.status}.`), output);
  }
  return {output, deployId: jobId};
}

/**
 * Prints the org's account of a finished deployment to the job log: the
 * components, the failures and the test results, as the CLI prints them when it
 * waits itself. One more request to the org.
 *
 * Never throws: the verdict is already read, and a report that could not be
 * printed is a line in the log rather than a red run.
 *
 * @param {string} jobId The deployment's job id
 * @param {string} orgAlias Org the deployment ran in
 * @return {Promise<string>} What the CLI printed
 */
async function showReport(jobId, orgAlias) {
  try {
    return await run('sf', ['project', 'deploy', 'report', '--job-id', jobId, '--target-org', orgAlias]);
  } catch (thrown) {
    console.log(`Could not print the report for ${jobId}: ${thrown.message}`);
    return thrown.output ?? '';
  }
}

/**
 * Gives a failure the transcript a caller quotes, and an exit code if it has none.
 *
 * @param {Error} failure The failure
 * @param {string} output The CLI's transcript so far
 * @return {Error} The same failure
 */
function withOutput(failure, output) {
  failure.output = output;
  failure.exitCode ??= 1;
  return failure;
}

/**
 * Reads the org's own structured result for a finished deployment.
 *
 * A second call rather than `--json` on the deployment itself, and that is the
 * point: `--json` prints nothing until the run ends, so a two-hour validation
 * would have an empty job log and a cancelled job could not cancel the
 * deployment it started. Asking for the report afterwards costs one API call
 * and keeps both.
 *
 * @param {string} jobId The deployment's job id
 * @param {string} orgAlias Org the deployment ran in
 * @return {Promise<object|null>} The CLI's parsed answer, or null when it could not be read
 */
export async function fetchDeployReport(jobId, orgAlias) {
  if (!jobId) {
    return null;
  }
  try {
    const output = await run(
      'sf',
      ['project', 'deploy', 'report', '--job-id', jobId, '--target-org', orgAlias, '--json'],
      {echo: false, capture: true}
    );
    return JSON.parse(output);
  } catch (thrown) {
    // Never fatal: this is a report on work that has already finished, and its
    // absence is worth a line in the log rather than a red run.
    console.log(`Could not read the deployment report for ${jobId}: ${thrown.message}`);
    return null;
  }
}

/**
 * The deploy id in a command's output, which is what a quick deploy is made
 * from.
 *
 * The *last* match, not the first: the CLI prints the id as it starts and again
 * as it finishes, and a retried request prints more than one.
 *
 * @param {string} output The CLI's output
 * @return {string|undefined} The job id, or undefined when it printed none
 */
export function deployIdFrom(output) {
  return String(output ?? '').match(DEPLOY_ID_PATTERN)?.at(-1);
}

/**
 * The deploy id in a command's output that is not the one it was given.
 *
 * A quick deploy is asked for by the validation's id and answers with the new
 * deployment's; the transcript carries both, and only the second is this run's.
 *
 * @param {string} output The CLI's output
 * @param {string} [promotedFrom] An id to disregard
 * @return {string|undefined} The last other id, or undefined when there is none
 */
export function newDeployId(output, promotedFrom) {
  const ids = String(output ?? '').match(DEPLOY_ID_PATTERN) ?? [];
  return ids.filter((id) => id !== promotedFrom).at(-1);
}
