import {mkdtemp}                                 from 'node:fs/promises';
import {tmpdir}                                  from 'node:os';
import {join}                                    from 'node:path';
import {anchorTag, recordDeployed}               from '../lib/anchor.mjs';
import {resolveConfig}                           from '../lib/config.mjs';
import {connectionFor}                           from '../lib/connection.mjs';
import {requireContained}                        from '../lib/contained.mjs';
import {error, group, setOutput, summary}        from '../lib/core.mjs';
import {buildDelta, isEmpty, resolveScope}       from '../lib/delta.mjs';
import {pruneDestructive, renderPruned}          from '../lib/destructive.mjs';
import {renderFlowDeletions, stageFlowDeletions} from '../lib/flows.mjs';
import {failureMessage}                          from '../lib/inputs.mjs';
import {errorTitle, MalyaviRefusal}              from '../lib/malyavi.mjs';
import {findValidation}                          from '../lib/quick-deploy.mjs';
import {
  summaryAfresh,
  summaryDelta,
  summaryFailed,
  summaryFull,
  summaryNothing,
  summaryRefused,
  summarySucceeded
}                                                from '../lib/report.mjs';
import {resolveTestLevel}                        from '../lib/test-level.mjs';
import {installToolchain}                        from '../lib/toolchain.mjs';

/**
 * Deploys metadata to an org — what changed since the last deployment, or the
 * whole source directory when an org has to be seeded or resynced.
 *
 * The delta is built before the org is touched, so a push carrying no metadata
 * costs no login; and the anchor tag moves last, so it only ever records a
 * deployment that actually finished.
 *
 * A delta that a pull request already validated can be *promoted* instead of
 * deployed: `quick-deploy` looks for the validation action's record of this
 * tree and, when the org still holds the result, deploys it by its job id
 * without running the tests again. See `lib/quick-deploy.mjs` for the bar a
 * record has to clear, and `lib/validation-record.mjs` for the record.
 *
 * A delta of markup alone — components, pages, email templates — is deployed
 * without the Apex tests whatever level was asked for, because nothing in it
 * is reachable from one; see `lib/test-level.mjs`. The validation action
 * applies the same rule, so its record of such a change says `NoTestRun`,
 * and a deployment that resolves to the same level promotes it.
 *
 * How the org is reached — the CLI with a credential, or requests Malyavi
 * signs — is `lib/connection.mjs`'s to know, and nothing here depends on it.
 */

/** The resolved configuration, for the signal handlers and the failure handler. */
let config = null;

/** How this run reaches the org; see `lib/connection.mjs`. */
let org = null;

let shuttingDown = false;

/**
 * Cancels the org-side deployment when the runner is taken away.
 *
 * @param {string} signal The signal received
 * @return {Promise<void>}
 */
async function handleSignal(signal) {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  console.log(`\nReceived ${signal}. Cancelling the deployment…`);
  await org?.teardown();
  process.exit(1);
}

for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.on(signal, () => handleSignal(signal));
}

/**
 * Resolves the configuration, works out the scope, deploys it, records it.
 *
 * @return {Promise<void>}
 */
async function main() {
  config = await resolveConfig();
  org = connectionFor(config);
  if (config.cwd !== '.') {
    process.chdir(config.cwd);
  }

  if (config.installToolchain) {
    await group('Install the Salesforce CLI', async () => installToolchain({
      ...config,
      needsDelta: config.mode === 'delta',
      installDir: config.malyavi ? await emptyDir() : undefined
    }));
  }

  if (config.malyavi) {
    await requireContained(config);
  }

  if (config.mode === 'full') {
    if (config.quickDeploy) {
      console.log('A full deployment is not a delta, so there is no validation to promote.');
    }
    await deployFull();
    return;
  }
  await deployDelta();
}

/**
 * Deploys what changed since the last deployment.
 *
 * @return {Promise<void>}
 */
async function deployDelta() {
  const delta = await group('Build the delta manifest', () => buildDelta(config));
  await publishDelta(delta);

  if (isEmpty(delta)) {
    console.log('No deployable metadata changed; nothing to deploy.');
    // The org already matches this commit, so the anchor advances anyway —
    // otherwise every later delta keeps re-diffing from a commit that was
    // applied long ago, and grows for as long as nobody notices.
    const anchor = await advanceAnchor(delta.headSha);
    await summary(summaryNothing(config, delta, anchor));
    await publishOutcome('skipped', undefined, anchor);
    return;
  }

  // Decided before the record is looked up, so the level a validation has to
  // have run is the level this deployment would actually run.
  const testing = resolveTestLevel(delta, config);
  if (testing.skipped) {
    console.log(testing.reason);
  }
  const ran = {...config, testLevel: testing.testLevel, tests: testing.tests};

  // Looked up before the login: the record and the trees are GitHub's and
  // git's to answer, and a delta nothing validated should not wait on the org
  // to find that out.
  const validation = await findCoveringValidation(delta, ran);

  await group('Authenticate to the org', () => org.connect());

  if (validation && await promote(validation, delta, ran)) {
    return;
  }

  if (config.pruneDestructive && !delta.destructive.isEmpty) {
    const pruned = await group(
      'Check the deletions against the org',
      () => pruneDestructive(delta.destructive, {...config, list: org.listMembers})
    );
    delta.destructive = pruned.manifest;
    await summary(summaryDelta(config, delta) + renderPruned(pruned));
    await publishDelta(delta);

    if (isEmpty(delta)) {
      console.log('Every change in this range is a deletion the org has already applied.');
      const anchor = await advanceAnchor(delta.headSha);
      await publishOutcome('skipped', undefined, anchor);
      return;
    }
  } else {
    await summary(summaryDelta(config, delta));
  }

  // The same rewrite the validation action makes, so the package sent here is
  // the package a validation of this delta checked; see `lib/flows.mjs`.
  if (config.retireFlows && !delta.destructive.isEmpty) {
    const staged = await group(
      'Check the deleted flows against the org',
      () => stageFlowDeletions(delta, config, {versions: org.flowVersions})
    );
    await summary(renderFlowDeletions(staged));
    await publishDelta(delta);
  }

  await send({...resolveScope(delta, config), delta}, delta.headSha, ran, testing.reason);
}

/**
 * Looks for a validation that covers exactly this delta, when asked to.
 *
 * A check-only run never promotes: a quick deploy is a real deployment, and a
 * run that promised to save nothing keeps that promise ahead of saving time.
 *
 * @param {object} delta The delta description
 * @param {object} ran The configuration with the test level this run would use
 * @return {Promise<{ tag: string, record: object }|null>} The validation to promote, or null
 */
async function findCoveringValidation(delta, ran) {
  if (!config.quickDeploy) {
    return null;
  }
  if (config.checkOnly) {
    console.log('Check-only run; a validation is not promoted into the org.');
    return null;
  }

  const found = await group('Look for a validation to promote', () => findValidation(delta, ran));
  if (!found.record) {
    console.log(`No validation to promote: ${found.reason}.`);
    await summary(summaryAfresh(found.reason, ran.testLevel !== 'NoTestRun'));
    return null;
  }
  console.log(`Validation ${found.record.deployId} (${found.tag}) covers this delta.`);
  return found;
}

/**
 * Promotes a validation: checks that the org still holds its result, then
 * deploys it by its job id, without the tests.
 *
 * Two outcomes hand the run back to the ordinary path — the org does not
 * have the validation, or refuses to promote it before any deployment starts.
 * Both are worth a line and nothing more, because the ordinary path was what
 * the run would have done anyway. A quick deploy that started and then failed
 * is a verdict, and is reported as one.
 *
 * @param {{ tag: string, record: object }} validation The validation to promote
 * @param {object} delta The delta description
 * @param {object} ran The configuration with the test level this run would use
 * @return {Promise<boolean>} True when the delta reached the org this way
 */
async function promote({tag, record}, delta, ran) {
  const {deployId} = record;

  const refused = await group(
    `Check validation ${deployId} in the org`,
    () => org.verifyValidation(deployId)
  );
  if (refused) {
    console.log(`Not promoting ${deployId}: ${refused}.`);
    await summary(summaryAfresh(refused, ran.testLevel !== 'NoTestRun'));
    return false;
  }

  const scope = {label: `the delta, as validated by \`${tag}\``, promotedFrom: deployId};

  let result;
  try {
    result = await org.promote(deployId);
  } catch (thrown) {
    if (thrown instanceof MalyaviRefusal) {
      throw thrown;
    }
    await summary(summaryDelta(config, delta));
    await summary(summaryFailed(config, scope, thrown.output ?? thrown.message));
    await publishOutcome('failed', undefined, undefined, deployId);
    throw thrown;
  }
  if (!result) {
    const reason = `the org would not promote validation \`${deployId}\`; see the job log for its answer`;
    console.log(`${reason}.`);
    await summary(summaryAfresh(reason, ran.testLevel !== 'NoTestRun'));
    return false;
  }

  const anchor = await advanceAnchor(delta.headSha);
  await summary(summaryDelta(config, delta));
  await summary(summarySucceeded(config, scope, anchor));
  await publishOutcome('passed', result.deployId, anchor, deployId);
  return true;
}

/**
 * Deploys the whole source directory.
 *
 * The bootstrap: a delta only carries what changed, so an org that has never
 * received the full tree fails on components no diff ever touches. Also the
 * way back after an org has drifted.
 *
 * @return {Promise<void>}
 */
async function deployFull() {
  const headSha = config.headSha || process.env.GITHUB_SHA;
  console.log(`Deploying all of ${config.sourceDir}/ — no delta.`);
  await summary(summaryFull(config, headSha));

  await group('Authenticate to the org', () => org.connect());
  await send(resolveScope({}, config), headSha, config);
}

/**
 * Runs the deployment and reports it.
 *
 * @param {{ args: string[], label: string, delta?: object }} scope What to deploy
 * @param {string|undefined} headSha The commit being deployed
 * @param {object} ran The configuration with the test level this run uses
 * @param {string} [testNote] Why that level is not the one asked for, when it is not
 * @return {Promise<void>}
 */
async function send(scope, headSha, ran, testNote = '') {
  let result;
  try {
    result = await org.deploy(scope, ran);
  } catch (thrown) {
    if (thrown instanceof MalyaviRefusal) {
      throw thrown;
    }
    await summary(summaryFailed(config, scope, thrown.output ?? thrown.message));
    await publishOutcome('failed');
    throw thrown;
  }

  const anchor = await advanceAnchor(headSha);
  await summary(summarySucceeded(ran, scope, anchor, testNote));
  await publishOutcome('passed', result.deployId, anchor);
}

/**
 * A new directory with nothing in it, to install the toolchain from.
 *
 * npm and the CLI read configuration from the directory they run in, and an
 * `.npmrc` in the repository could name the registry they install from.
 *
 * @return {Promise<string>} Its path
 */
function emptyDir() {
  return mkdtemp(join(process.env.RUNNER_TEMP || tmpdir(), 'toolchain-'));
}

/**
 * Moves the anchor, and describes where it ended up.
 *
 * @param {string|undefined} sha The commit now deployed
 * @return {Promise<{ anchored: boolean, tag: string, sha: string }>} What the anchor records
 */
async function advanceAnchor(sha) {
  const tag = anchorTag(config);
  const anchored = await recordDeployed(sha, {
    tag,
    checkOnly: config.checkOnly,
    moveAnchor: config.moveAnchor
  });
  return {anchored, tag, sha: sha ?? ''};
}

/**
 * Publishes what the delta says, which is known before the org is involved.
 *
 * @param {object} delta The delta description
 * @return {Promise<void>}
 */
async function publishDelta(delta) {
  await setOutput('components', delta?.package?.componentCount ?? 0);
  await setOutput('deletions', delta?.destructive?.componentCount ?? 0);
  await setOutput('base-sha', delta?.baseSha ?? '');
  await setOutput('manifest-path', delta?.package?.path ?? '');
  await setOutput('destructive-path', delta?.destructive?.path ?? '');
}

/**
 * Publishes the verdict.
 *
 * @param {string} outcome `passed`, `failed` or `skipped`
 * @param {string} [deployId] The deployment's job id
 * @param {{ anchored: boolean, tag: string, sha: string }} [anchor] What the anchor records
 * @param {string} [promotedFrom] The validation's job id, when one was promoted
 * @return {Promise<void>}
 */
async function publishOutcome(outcome, deployId, anchor, promotedFrom) {
  await setOutput('outcome', outcome);
  await setOutput('deploy-id', deployId ?? '');
  await setOutput('promoted-from', promotedFrom ?? '');
  await setOutput('anchor-tag', anchor?.tag ?? '');
  await setOutput('deployed-sha', anchor?.anchored ? anchor.sha : '');
}

try {
  await main();
} catch (thrown) {
  error(failureMessage(thrown), {title: errorTitle(thrown)});
  if (thrown instanceof MalyaviRefusal) {
    await summary(summaryRefused(config, thrown));
  }
  await setOutput('outcome', 'failed');
  process.exitCode = 1;
} finally {
  // Through Malyavi there is no session for `logout` to spare, and a
  // deployment still running is cancelled whatever it says.
  if (config?.logout || config?.malyavi) {
    await org?.teardown();
  }
}
