import {readFile}                                                        from 'node:fs/promises';
import {tmpdir}                                                          from 'node:os';
import {join}                                                            from 'node:path';
import {DEFAULT_TAG_PREFIX}                                              from './anchor.mjs';
import {booleanInput, ConfigError, input, intInput, listInput, rawInput} from './inputs.mjs';
import {isMalyaviAddress}                                                from './malyavi.mjs';
import {DEFAULT_VALIDATION_TAG_PREFIX}                                   from './validation-record.mjs';

/**
 * The action's inputs, resolved into one object.
 */

/** What a run deploys: only what changed, or the whole source directory. */
export const MODES = ['delta', 'full'];

/** Test levels the Metadata API accepts. */
export const TEST_LEVELS = ['NoTestRun', 'RunSpecifiedTests', 'RunLocalTests', 'RunAllTestsInOrg'];

/** Where the delta manifests are written, under the working directory. */
export const DELTA_DIR = '.delta';

/** Where a run through Malyavi assembles the package it sends, under the working directory. */
export const MDAPI_DIR = 'mdapi-deploy';

/** The shortest `poll-interval` taken, in seconds. */
export const MIN_POLL_INTERVAL = 5;

/**
 * Resolves every input.
 *
 * @return {Promise<object>} Resolved configuration
 * @throws {ConfigError} When a credential is incomplete or an input is malformed
 */
export async function resolveConfig() {
  const cwd = input('working-directory', '.');
  const orgAlias = input('org-alias', 'deploy-target');

  const mode = input('mode', 'delta').toLowerCase();
  if (!MODES.includes(mode)) {
    throw new ConfigError(`Unknown \`mode\` "${mode}"; expected one of ${MODES.join(', ')}.`);
  }

  const testLevel = input('test-level', 'RunLocalTests');
  if (!TEST_LEVELS.includes(testLevel)) {
    throw new ConfigError(`Unknown \`test-level\` "${testLevel}"; expected one of ${TEST_LEVELS.join(', ')}.`);
  }
  const tests = listInput('tests');
  if (testLevel === 'RunSpecifiedTests' && tests.length === 0) {
    throw new ConfigError('`test-level: RunSpecifiedTests` needs the `tests` input to name the classes to run.');
  }

  const destructive = input('destructive-changes', 'post').toLowerCase();
  if (!['post', 'pre', 'ignore'].includes(destructive)) {
    throw new ConfigError(`Unknown \`destructive-changes\` "${destructive}"; expected post, pre or ignore.`);
  }

  const malyavi = resolveMalyavi();
  const config = {
    ...(malyavi ? {} : resolveCredentials(orgAlias)),
    malyavi,
    cwd,
    orgAlias,
    mode,
    checkOnly: booleanInput('check-only', false),
    quickDeploy: booleanInput('quick-deploy', false),
    validationTagPrefix: input('validation-tag-prefix', DEFAULT_VALIDATION_TAG_PREFIX),
    sourceDirs: listInput('source-dirs', ['force-app']),
    baseSha: input('base-sha'),
    beforeSha: input('before-sha'),
    headSha: input('head-sha'),
    ignoreWhitespace: booleanInput('ignore-whitespace', true),
    destructive,
    pruneDestructive: booleanInput('prune-destructive', true),
    retireFlows: booleanInput('retire-flows', true),
    testLevel,
    tests,
    waitMinutes: intInput('wait-minutes', 30),
    pollInterval: intInput('poll-interval', 30),
    apiVersion: input('api-version'),
    installToolchain: booleanInput('install-toolchain', true),
    cliVersion: input('sf-cli-version', 'latest'),
    sgdVersion: input('sgd-version', 'latest'),
    moveAnchor: booleanInput('move-anchor', true),
    tagPrefix: input('tag-prefix', DEFAULT_TAG_PREFIX),
    anchorTag: input('anchor-tag'),
    environment: input('environment', process.env.GITHUB_REF_NAME ?? ''),
    logout: booleanInput('logout', true),
    label: input('label', 'Deployment'),
    // Relative, and they stay relative: the script changes into the working
    // directory once, so the CLI, git and every file read agree about where
    // they are without any of them being handed a directory.
    deltaDir: DELTA_DIR,
    mdapiDir: MDAPI_DIR
  };

  // Every reading is a request against the org's daily allowance, so a run that
  // read faster than this would spend it as the CLI's own wait did.
  if (config.pollInterval < MIN_POLL_INTERVAL) {
    throw new ConfigError(
      `The \`poll-interval\` input must be at least ${MIN_POLL_INTERVAL} seconds, not ${config.pollInterval}.`
    );
  }
  config.apiVersion ||= await projectApiVersion(cwd);
  return config;
}

/** An org's id, in the eighteen characters Salesforce's APIs give it. */
const ORG_ID = /^00D[A-Za-z0-9]{15}$/;

/** The inputs of a credential of the run's own. */
const CREDENTIAL_INPUTS = ['jwt-key', 'username', 'client-id', 'auth-url'];

/**
 * Resolves the connection through Malyavi, when `malyavi-org-id` asks for it.
 *
 * Refused beside a credential rather than ranked against one: a run that
 * quietly used the other would deploy to an org nobody meant.
 *
 * A missing or malformed id or address carries a refusal's code: it is the
 * workflow file that is wrong, so nothing may set out to correct the changes
 * for it. An id is missing, rather than not in use, when Malyavi's address is
 * given and nothing of a credential is: an unset variable arrives as empty.
 *
 * @return {{ orgId: string, url: string }|null} The org and Malyavi's address, or null for a run with a credential of its own
 * @throws {ConfigError} When the id or the address is missing or malformed, or a credential was passed as well
 */
export function resolveMalyavi() {
  const orgId = input('malyavi-org-id');
  if (!orgId) {
    if (input('malyavi-url') && !CREDENTIAL_INPUTS.some((name) => input(name))) {
      throw new ConfigError(
        'The `malyavi-org-id` input is required with `malyavi-url`: the org\'s 18-character id. If the workflow ' +
        'file takes it from a variable, check that the variable is set.',
        {refusal: 'malyavi_org_id_invalid'}
      );
    }
    return null;
  }
  if (rawInput('jwt-key') || rawInput('auth-url')) {
    throw new ConfigError(
      'Pass either `malyavi-org-id` or a credential (`jwt-key`, `auth-url`), not both: they are different ways ' +
      'to reach the org.'
    );
  }
  if (!ORG_ID.test(orgId)) {
    throw new ConfigError(
      'The `malyavi-org-id` input must be the org\'s 18-character id, which starts with 00D.',
      {refusal: 'malyavi_org_id_invalid'}
    );
  }
  const url = input('malyavi-url');
  if (!url) {
    throw new ConfigError(
      'The `malyavi-url` input is required with `malyavi-org-id`: the address of Malyavi, as the workflow file ' +
      'it wrote for the org gives it.',
      {refusal: 'malyavi_url_invalid'}
    );
  }
  if (!isMalyaviAddress(url)) {
    throw new ConfigError(
      'The `malyavi-url` input must be an https address with no user name, query, fragment or trailing slash.',
      {refusal: 'malyavi_url_invalid'}
    );
  }
  return {orgId, url};
}

/**
 * Resolves the credential, and refuses an incomplete one by name.
 *
 * @param {string} orgAlias Alias the org is authenticated under, which names the key file
 * @return {{ authUrl: string, jwtKey: string, username: string, instanceUrl: string, clientId: string, keyPath: string }} Resolved credential
 * @throws {ConfigError} When neither credential shape is complete
 */
export function resolveCredentials(orgAlias) {
  const authUrl = rawInput('auth-url');
  const jwtKey = rawInput('jwt-key');
  const username = input('username');
  const clientId = input('client-id');
  const keyPath = join(process.env.RUNNER_TEMP || tmpdir(), `sf-auth-${orgAlias}.key`);

  if (authUrl) {
    return {authUrl, jwtKey: '', username, instanceUrl: '', clientId: '', keyPath};
  }

  const missing = [];
  if (!jwtKey) {
    missing.push('jwt-key');
  }
  if (!username) {
    missing.push('username');
  }
  if (!clientId) {
    missing.push('client-id');
  }
  if (missing.length > 0) {
    throw new ConfigError(
      `Missing credential: ${missing.map((name) => `\`${name}\``).join(', ')}. ` +
      'Either pass those three for the JWT bearer flow, or pass `auth-url` alone for an sfdx auth URL, ' +
      'or `malyavi-org-id` for an org connected to Malyavi.'
    );
  }

  return {
    authUrl: '',
    jwtKey,
    username,
    instanceUrl: input('instance-url', 'https://login.salesforce.com'),
    clientId,
    keyPath
  };
}

/**
 * The API version the project declares, for rewriting a manifest that carries
 * none of its own.
 *
 * @param {string} cwd Directory holding sfdx-project.json
 * @return {Promise<string>} The version, or an empty string when there is none
 */
export async function projectApiVersion(cwd) {
  try {
    const project = JSON.parse(await readFile(join(cwd, 'sfdx-project.json'), 'utf8'));
    return String(project.sourceApiVersion ?? '');
  } catch {
    return '';
  }
}
