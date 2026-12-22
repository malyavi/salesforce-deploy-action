import {after, before, describe, it}                                             from 'node:test';
import {execFileSync, spawn}                                                     from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir}                                                                  from 'node:os';
import {delimiter, dirname, join, resolve}                                       from 'node:path';
import {pathToFileURL}                                                           from 'node:url';
import assert                                                                    from 'node:assert/strict';
import {ACCESS_TOKEN, DEPLOY_ID, MALYAVI_URL, ORG_ID, VALIDATION_ID}             from './fixtures/org.mjs';

/**
 * The whole script, run once with a credential and once through Malyavi over
 * the same change and the same org: what it reports and where it leaves the
 * anchor has to be the same, and one push must never be deployed twice.
 */

const FIXTURES = resolve('test/fixtures');
const SCRIPT = resolve('scripts/deploy.mjs');
const CLEANUP = resolve('scripts/cleanup.mjs');

const WITH_KEY = {
  INPUT_JWT_KEY: '-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----',
  INPUT_USERNAME: 'ci@example.com',
  INPUT_CLIENT_ID: '3MVG9abc'
};
const THROUGH_MALYAVI = {
  INPUT_MALYAVI_ORG_ID: ORG_ID,
  INPUT_MALYAVI_URL: MALYAVI_URL,
  ACTIONS_ID_TOKEN_REQUEST_URL: 'https://identity.test/token?api-version=2',
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'request-token'
};
const PROMOTING = {INPUT_QUICK_DEPLOY: 'true'};

let root;
let repo;
let headSha;
let record;

before(() => {
  root = mkdtempSync(join(tmpdir(), 'modes-'));
  repo = join(root, 'repo');
  const git = (...args) => execFileSync('git', args, {cwd: repo, stdio: 'pipe', encoding: 'utf8'}).trim();
  const write = (path, text) => {
    mkdirSync(dirname(join(repo, path)), {recursive: true});
    writeFileSync(join(repo, path), text);
  };
  mkdirSync(repo);
  git('init', '--quiet', '--initial-branch=main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  write('sfdx-project.json', JSON.stringify({packageDirectories: [{path: 'force-app'}], sourceApiVersion: '67.0'}));
  write('force-app/main/default/classes/Smoke.cls', 'public class Smoke {}');
  write('force-app/main/default/flows/Active_Flow.flow-meta.xml', '<Flow/>');
  git('add', '-A');
  git('commit', '--quiet', '-m', 'base');
  git('tag', 'base');
  git('rm', '--quiet', 'force-app/main/default/flows/Active_Flow.flow-meta.xml');
  git('commit', '--quiet', '-m', 'head');
  headSha = git('rev-parse', 'HEAD');
  record = {
    deployId: VALIDATION_ID,
    validatedAt: new Date().toISOString(),
    baseSha: git('rev-parse', 'base'),
    baseTree: git('rev-parse', 'base^{tree}'),
    headSha,
    headTree: git('rev-parse', 'HEAD^{tree}'),
    sourceDirs: ['force-app'],
    destructive: 'post',
    ignoreWhitespace: true,
    retireFlows: true,
    testLevel: 'RunLocalTests'
  };
});

after(() => rmSync(root, {recursive: true, force: true}));

/**
 * Starts a script the way the action's step does.
 *
 * @param {object} inputs Environment of this run's own
 * @param {object} [scenario] How the org and Malyavi behave; see fixtures/network.mjs
 * @param {string} [script] Which script
 * @return {{ child: object, done: Promise<object>, log: () => object[] }} The process, what it left behind, and the requests so far
 */
function start(inputs, scenario = {}, script = SCRIPT) {
  const dir = mkdtempSync(join(root, 'run-'));
  const file = (name) => join(dir, name);
  const read = (name) => (existsSync(file(name)) ? readFileSync(file(name), 'utf8') : '');
  const log = () => read('log').split('\n').filter(Boolean).map((line) => JSON.parse(line));

  // A checkout of its own: a run writes its delta and its package there.
  const cwd = file('repo');
  execFileSync('git', ['clone', '--quiet', repo, cwd], {stdio: 'pipe'});

  const child = spawn(process.execPath, ['--import', pathToFileURL(join(FIXTURES, 'network.mjs')).href, script], {
    cwd,
    env: {
      PATH: [join(FIXTURES, 'bin'), process.env.PATH].join(delimiter),
      HOME: dir,
      RUNNER_TEMP: dir,
      GITHUB_REPOSITORY: 'octocat/hello-world',
      GITHUB_TOKEN: 'github-token',
      GITHUB_SHA: headSha,
      GITHUB_OUTPUT: file('output'),
      GITHUB_ENV: file('env'),
      GITHUB_STEP_SUMMARY: file('summary'),
      FAKE_LOG: file('log'),
      FAKE_SCENARIO: JSON.stringify(scenario),
      INPUT_BASE_SHA: 'base',
      INPUT_INSTALL_TOOLCHAIN: 'false',
      INPUT_ENVIRONMENT: 'main',
      ...inputs
    }
  });
  let printed = '';
  child.stdout.on('data', (chunk) => {
    printed += chunk;
  });
  child.stderr.on('data', (chunk) => {
    printed += chunk;
  });
  const done = new Promise((settle) => child.on('close', (code) => settle({
    code,
    printed,
    log: log(),
    outputs: Object.fromEntries([...read('output').matchAll(/^(.+?)<<(ghadelimiter_.+)\n([\s\S]*?)\n\2$/gm)]
      .map(([, name, , value]) => [name, value])),
    summary: read('summary'),
    env: read('env'),
    package: (name) => read(join('repo/mdapi-deploy', name)),
    manifest: read('repo/.delta/package/package.xml'),
    definition: read('repo/force-app/main/default/flowDefinitions/Active_Flow.flowDefinition-meta.xml')
  })));
  return {child, done, log};
}

const run = (...args) => start(...args).done;
const both = (scenario, inputs = {}) => Promise.all([
  run({...WITH_KEY, ...inputs}, scenario), run({...THROUGH_MALYAVI, ...inputs}, scenario)
]);
const toOrg = ({log}, method) => log.filter((entry) => entry.salesforce?.startsWith(method));
const cli = ({log}) => log.filter((entry) => entry.sf).map((entry) => entry.sf.slice(0, 3).join(' '));

/** Where a run left the anchor: every write it made to GitHub. */
const tagWrites = ({log}) => log.filter((entry) => entry.github);
const ANCHORED = () => [{github: 'PATCH /git/refs/tags/ci/deployed/main', body: {sha: headSha, force: true}}];

describe('a deployment, with a credential and through Malyavi', () => {
  it('succeeds with the same outputs and summary, and moves the anchor once', async () => {
    const [key, malyavi] = await both();
    assert.equal(key.code, 0, key.printed);
    assert.equal(malyavi.code, 0, malyavi.printed);
    assert.equal(key.outputs.outcome, 'passed');
    assert.equal(key.outputs['deploy-id'], DEPLOY_ID);
    assert.equal(key.outputs['deployed-sha'], headSha);
    assert.equal(key.outputs.deletions, '3', 'One class and two flow versions; the class already gone is dropped.');
    assert.deepEqual(tagWrites(key), ANCHORED());

    assert.deepEqual(malyavi.outputs, key.outputs);
    assert.equal(malyavi.summary, key.summary);
    assert.deepEqual(tagWrites(malyavi), ANCHORED());
  });

  it('leaves the anchor where it was when the org does not report success', async () => {
    for (const result of ['failed', 'partial']) {
      const [key, malyavi] = await both({result});
      for (const each of [key, malyavi]) {
        assert.equal(each.code, 1);
        assert.equal(each.outputs.outcome, 'failed');
        assert.equal(each.outputs['deployed-sha'], '');
        assert.deepEqual(tagWrites(each), []);
      }
      assert.deepEqual(malyavi.outputs, key.outputs);
    }
  });

  it('quotes the org\'s failures in the summary', async () => {
    const {summary} = await run(THROUGH_MALYAVI, {result: 'failed'});
    assert.match(summary, /ApexClass Smoke \(3:9\): Variable does not exist: x/);
    assert.match(summary, /SmokeTest\.answers/);
  });

  it('moves the anchor and asks nobody for a push with nothing to deploy', async () => {
    const [key, malyavi] = await both({nothing: true});
    assert.equal(malyavi.outputs.outcome, 'skipped');
    assert.deepEqual(malyavi.outputs, key.outputs);
    assert.deepEqual(tagWrites(malyavi), ANCHORED());
    assert.equal(malyavi.log.some((entry) => entry.malyavi || entry.salesforce), false);
  });

  it('saves nothing and moves nothing when it is a check alone', async () => {
    const malyavi = await run({...THROUGH_MALYAVI, INPUT_CHECK_ONLY: 'true'});
    assert.equal(malyavi.code, 0, malyavi.printed);
    assert.equal(toOrg(malyavi, 'POST')[0].options.checkOnly, true);
    assert.deepEqual(tagWrites(malyavi), []);
  });

  it('deploys the whole directory for a full run, with no deletions', async () => {
    const malyavi = await run({...THROUGH_MALYAVI, INPUT_MODE: 'full'});
    assert.equal(malyavi.code, 0, malyavi.printed);
    const [sent] = toOrg(malyavi, 'POST');
    assert.ok(sent.files.includes('classes/Smoke.cls'));
    assert.equal(sent.files.some((name) => name.startsWith('destructive')), false);
    assert.deepEqual(tagWrites(malyavi), ANCHORED());
  });
});

describe('what a run through Malyavi sends', () => {
  it('sends the package once, with the deletions the org still has after it', async () => {
    const result = await run(THROUGH_MALYAVI);
    const [sent, ...more] = toOrg(result, 'POST');
    assert.deepEqual(more, []);
    assert.deepEqual(sent.options, {
      rollbackOnError: true, ignoreWarnings: false, singlePackage: true, testLevel: 'RunLocalTests', checkOnly: false
    });
    assert.ok(sent.files.includes('package.xml'));
    assert.ok(sent.files.includes('classes/Smoke.cls'));
    assert.ok(sent.files.includes('destructiveChangesPost.xml'));
  });

  it('sends the deletions before it when asked to', async () => {
    const [sent] = toOrg(await run({...THROUGH_MALYAVI, INPUT_DESTRUCTIVE_CHANGES: 'pre'}), 'POST');
    assert.ok(sent.files.includes('destructiveChangesPre.xml'));
    assert.equal(sent.files.includes('destructiveChangesPost.xml'), false);
  });

  it('names the flow versions Malyavi answered, and deactivates the active one in the package', async () => {
    const result = await run(THROUGH_MALYAVI);
    const deletions = result.package('destructiveChangesPost.xml');
    assert.deepEqual([...deletions.matchAll(/<members>(.*)<\/members>/g)].map(([, name]) => name),
      ['OldClass', 'Active_Flow-1', 'Active_Flow-2']);
    assert.match(result.manifest, /<members>Active_Flow<\/members>\s*<name>FlowDefinition<\/name>/);
    assert.match(result.definition, /<activeVersionNumber>0</);
  });

  it('sends a manifest that names nothing beside a change that only deletes', async () => {
    const result = await run({...THROUGH_MALYAVI, INPUT_RETIRE_FLOWS: 'false'}, {onlyDeletions: true});
    assert.equal(result.code, 0, result.printed);
    const [sent] = toOrg(result, 'POST');
    assert.ok(sent.files.includes('package.xml'));
    assert.ok(sent.files.includes('destructiveChangesPost.xml'));
    assert.equal(cli(result).includes('project convert source'), false);
  });

  it('leaves the CLI only the work that needs no org, with none of the job\'s secrets', async () => {
    const result = await run(THROUGH_MALYAVI);
    assert.deepEqual(cli(result), ['sgd source delta', 'project convert source']);
    const calls = result.log.filter((entry) => entry.sf);
    assert.deepEqual(calls.flatMap((entry) => entry.holds), []);
    assert.equal(calls.at(-1).replaces, 'true', 'The project\'s replacements apply, as in a deployment of source.');

    const withKey = await run(WITH_KEY);
    assert.ok(withKey.log.find((entry) => entry.sf).holds.includes('GITHUB_TOKEN'), 'A run with a credential is as it was.');
  });

  it('builds nothing from outside the repository, and asks nobody', async () => {
    const outside = {INPUT_SOURCE_DIRS: '..'};
    const result = await run({...THROUGH_MALYAVI, ...outside});
    assert.equal(result.code, 1);
    assert.match(result.printed, /::error::The source directory `\.\.` does not lead to a file of this repository/);
    assert.deepEqual(result.log, []);

    const withKey = await run({...WITH_KEY, ...outside});
    assert.equal(withKey.code, 0, 'A run with a credential is as it was.');
  });

  it('installs the CLI and its plugin from an empty directory, where no `.npmrc` applies', async () => {
    const installing = {INPUT_INSTALL_TOOLCHAIN: 'true'};
    const installs = ({log}) => log.filter((entry) => entry.npm || ['plugins', 'version'].includes(entry.sf?.[0]));
    const result = await run({...THROUGH_MALYAVI, ...installing});
    assert.equal(result.code, 0, result.printed);
    assert.deepEqual(installs(result).map((entry) => entry.from), [[], [], []]);

    const withKey = await run({...WITH_KEY, ...installing});
    assert.ok(installs(withKey).every((entry) => entry.from.includes('sfdx-project.json')));
  });

  it('uses each proof once, a new one for every reading, each asked for with an identity token of its own', async () => {
    const result = await run(THROUGH_MALYAVI, {runs: 4});
    const proofs = result.log.filter((entry) => entry.salesforce).map((entry) => entry.proof);
    assert.ok(proofs.length >= 6);
    assert.equal(new Set(proofs).size, proofs.length);
    const asks = result.log.filter((entry) => entry.malyavi);
    assert.equal(result.log.filter((entry) => entry.identity === MALYAVI_URL).length, asks.length);
    assert.ok(asks.every((entry) => entry.malyavi === MALYAVI_URL));
  });

  it('builds the package before it asks for the proof', async () => {
    const {log} = await run(THROUGH_MALYAVI);
    const built = log.findIndex((entry) => entry.sf?.[1] === 'convert');
    const asked = log.findIndex((entry) => entry.ask?.operation === 'start');
    assert.ok(built >= 0 && built < asked);
  });

  it('prints the access token nowhere but to have it masked, and never logs out', async () => {
    const result = await run(THROUGH_MALYAVI, {salesforce: {status: [500]}});
    const lines = result.printed.split('\n').filter((line) => line.includes(ACCESS_TOKEN));
    assert.ok(lines.length > 0);
    assert.ok(lines.every((line) => line === `::add-mask::${ACCESS_TOKEN}`), lines.join('\n'));
    assert.equal(cli(result).some((command) => /logout|login/.test(command)), false);
    assert.equal(`${result.summary}${result.env}`.includes(ACCESS_TOKEN), false);
  });

  it('keeps an org\'s message from being read as a workflow command', async () => {
    const {printed} = await run(THROUGH_MALYAVI, {result: 'failed'});
    const token = printed.match(/^::stop-commands::(.+)$/m)[1];
    const quoted = printed.slice(printed.indexOf('::stop-commands::'), printed.indexOf(`\n::${token}::`));
    assert.match(quoted, /::error::Assertion Failed/);
  });
});

describe('promoting a validation', () => {
  it('quick deploys it by its id, the same both ways, and follows the new deployment', async () => {
    const [key, malyavi] = await both({record}, PROMOTING);
    assert.equal(key.code, 0, key.printed);
    assert.equal(malyavi.code, 0, malyavi.printed);
    assert.equal(malyavi.outputs['promoted-from'], VALIDATION_ID);
    assert.equal(malyavi.outputs['deploy-id'], DEPLOY_ID);
    assert.deepEqual(malyavi.outputs, key.outputs);
    assert.equal(malyavi.summary, key.summary);
    assert.deepEqual(tagWrites(malyavi), ANCHORED());

    const posts = toOrg(malyavi, 'POST');
    assert.deepEqual(posts.map(({signedFor, body}) => ({signedFor, body})),
      [{signedFor: 'quick_deploy', body: {validatedDeployRequestId: VALIDATION_ID}}]);
    const followed = toOrg(malyavi, 'GET').slice(1).map(({salesforce}) => salesforce);
    assert.ok(followed.length > 0 && followed.every((url) => url.includes(DEPLOY_ID)));
  });

  it('deploys afresh, with the tests, when Salesforce refuses it', async () => {
    const [key, malyavi] = await both({record, promotionRefused: true}, PROMOTING);
    assert.equal(malyavi.code, 0, malyavi.printed);
    assert.deepEqual(malyavi.outputs, key.outputs);
    assert.equal(malyavi.summary, key.summary);
    assert.equal(malyavi.outputs['promoted-from'], '');
    assert.deepEqual(toOrg(malyavi, 'POST').map(({signedFor}) => signedFor), ['quick_deploy', 'start']);
    assert.match(malyavi.printed, /would not promote .*INVALID_ID_FIELD/);
  });

  it('does not deploy afresh beside a quick deploy that may have started', async () => {
    for (const answer of ['lost', 503]) {
      const result = await run({...THROUGH_MALYAVI, ...PROMOTING}, {record, salesforce: {quick_deploy: [answer]}});
      assert.equal(result.code, 1);
      assert.equal(toOrg(result, 'POST').length, 1, String(answer));
      assert.match(result.summary, /may be running in the org, so it was not sent again/);
      assert.deepEqual(tagWrites(result), []);
    }
  });

  it('is a failed deployment, not a fresh one, when it started and failed', async () => {
    const result = await run({...THROUGH_MALYAVI, ...PROMOTING}, {record, result: 'failed'});
    assert.equal(result.code, 1);
    assert.equal(toOrg(result, 'POST').length, 1);
    assert.equal(result.outputs['promoted-from'], VALIDATION_ID);
    assert.deepEqual(tagWrites(result), []);
  });
});

describe('a run Malyavi or Salesforce turns down', () => {
  const NOT_REGISTERED = {
    status: 403,
    error: 'repository_not_registered',
    message: 'This repository is not registered to deploy to this Salesforce org.'
  };

  it('fails with Malyavi\'s sentence, asked once, in the log and the summary', async () => {
    const result = await run(THROUGH_MALYAVI, {refuse: {components: NOT_REGISTERED}});
    assert.equal(result.code, 1);
    assert.equal(result.outputs.outcome, 'failed');
    assert.ok(result.printed.includes(`::error title=malyavi-refused::${NOT_REGISTERED.message}\n`));
    assert.ok(result.summary.includes(NOT_REGISTERED.message));
    assert.doesNotMatch(result.summary, /started/);
    assert.equal(result.log.filter((entry) => entry.malyavi).length, 1);
    assert.equal(cli(result).includes('project convert source'), false, 'Nothing is built for a run that is turned down.');
    assert.deepEqual(tagWrites(result), []);
  });

  it('stops at once when the permission is taken back while it is being followed', async () => {
    const stopped = {
      status: 403,
      error: 'deployments_stopped',
      message: 'Malyavi has stopped deployments to this org.'
    };
    const result = await run(THROUGH_MALYAVI, {refuse: {status: stopped}});
    assert.equal(result.log.filter((entry) => entry.ask?.operation === 'status').length, 1);
    assert.equal(toOrg(result, 'PATCH').length, 1, 'The deployment nobody can follow is cancelled.');
    assert.ok(result.summary.includes(stopped.message));
    assert.match(result.summary, /Its cancellation was requested, but it may have finished first/);
    assert.deepEqual(tagWrites(result), []);
  });

  it('says that the deployment had started, and which, when neither it nor its cancellation is signed for', async () => {
    const withdrawn = {
      about: DEPLOY_ID,
      status: 403,
      error: 'workflow_not_accepted',
      message: 'Malyavi does not accept this release.'
    };
    const refuse = {status: withdrawn, cancel: withdrawn};
    for (const [inputs, scenario] of [[{}, {refuse}], [PROMOTING, {refuse, record}]]) {
      const result = await run({...THROUGH_MALYAVI, ...inputs}, scenario);
      assert.equal(result.code, 1);
      assert.match(result.summary, /Deployment refused after it started/);
      for (const text of [result.summary, result.printed.match(/^::error title=malyavi-refused::.*$/m)[0]]) {
        assert.ok(text.includes(withdrawn.message));
        assert.ok(text.includes(`Deployment ${DEPLOY_ID} had already started`));
        assert.match(text, /could not be cancelled, so it may still finish: look at Deployment Status in Setup/);
      }
      assert.deepEqual(tagWrites(result), []);
    }
  });

  it('keeps the deletions when the org could not be asked about them', async () => {
    const unknown = {status: 502, error: 'lookup_refused', message: 'Salesforce did not answer what this org holds.'};
    const result = await run(THROUGH_MALYAVI, {refuse: {components: unknown, flow_versions: unknown}});
    assert.equal(result.code, 0, result.printed);
    assert.equal(result.outputs.deletions, '3', 'As the delta listed them: two classes and a flow.');
  });

  it('asks for a new proof when one has expired', async () => {
    const result = await run(THROUGH_MALYAVI, {salesforce: {start: [401]}});
    assert.equal(result.code, 0, result.printed);
    const asks = result.log.filter((entry) => entry.ask?.operation === 'start').map((entry) => entry.ask);
    assert.deepEqual(asks.map((ask) => ask.token_refused), [undefined, true]);
    const [first, second] = toOrg(result, 'POST');
    assert.notEqual(first.proof, second.proof);
  });

  it('rides out a connection lost while it is being followed, with a new proof for each try', async () => {
    const result = await run(THROUGH_MALYAVI, {salesforce: {status: ['lost', 'lost']}});
    assert.equal(result.code, 0, result.printed);
    const reads = toOrg(result, 'GET').map((entry) => entry.proof);
    assert.equal(new Set(reads).size, reads.length);
  });

  it('does not send the package twice when it may have arrived, and leaves the anchor', async () => {
    for (const answer of ['lost', 503]) {
      const result = await run(THROUGH_MALYAVI, {salesforce: {start: [answer]}});
      assert.equal(result.code, 1);
      assert.equal(toOrg(result, 'POST').length, 1, String(answer));
      assert.match(result.summary, /Deployment Status in Setup/);
      assert.deepEqual(tagWrites(result), []);
    }
  });

  it('sends the token only to the address it is made out to, which is the one given', async () => {
    const {code, printed, log} = await run(THROUGH_MALYAVI);
    assert.equal(code, 0, printed);
    assert.deepEqual([...new Set(log.filter((entry) => entry.malyavi).map((entry) => entry.malyavi))], [MALYAVI_URL]);
    assert.deepEqual([...new Set(log.filter((entry) => entry.identity).map((entry) => entry.identity))], [MALYAVI_URL]);
  });

  it('asks for no token without a sound address for Malyavi', async () => {
    for (const [url, message] of [['', /`malyavi-url` input is required/], ['http://malyavi.test', /must be an https address/]]) {
      const result = await run({...THROUGH_MALYAVI, INPUT_MALYAVI_URL: url});
      assert.equal(result.code, 1);
      assert.match(result.printed, message);
      assert.equal(result.log.some((entry) => entry.identity || entry.malyavi || entry.salesforce), false);
    }
  });

  it('is worth nothing at Malyavi when the address names another place', async () => {
    const result = await run({...THROUGH_MALYAVI, INPUT_MALYAVI_URL: 'https://elsewhere.test'});
    assert.equal(result.code, 1);
    assert.deepEqual([...new Set(result.log.filter((entry) => entry.identity).map((entry) => entry.identity))], ['https://elsewhere.test']);
    assert.equal(result.log.some((entry) => entry.salesforce), false);
  });

  it('follows no redirect, and sends no package to an address that is not Salesforce\'s', async () => {
    for (const [scenario, message] of [
      [{redirect: 'https://elsewhere.test/v1/deployments/requests'}, /answered with a redirect \(307\)/],
      [{orgUrl: 'https://elsewhere.test'}, /is not Salesforce's/]
    ]) {
      const result = await run(THROUGH_MALYAVI, scenario);
      assert.equal(result.code, 1);
      assert.match(result.summary, message);
      assert.deepEqual([...new Set(result.log.filter((entry) => entry.malyavi).map((entry) => entry.malyavi))], [MALYAVI_URL]);
      assert.equal(result.log.some((entry) => entry.salesforce), false);
      assert.deepEqual(tagWrites(result), []);
    }
  });

  it('titles the error of every refusal, whatever it says, and of nothing else', async () => {
    const errorsOf = ({printed}) => printed.split('\n').filter((line) => line.startsWith('::error'));
    for (const [env, scenario] of [
      [{}, {refuse: {start: {status: 403, error: 'event_not_allowed', message: 'Only a push may deploy.'}}}],
      [{}, {refuse: {status: {status: 503, error: 'unavailable', message: 'Try later.'}}}],
      [{}, {identityStatus: 500}],
      [{ACTIONS_ID_TOKEN_REQUEST_URL: ''}, {}],
      [{INPUT_MALYAVI_ORG_ID: ''}, {}],
      [{INPUT_MALYAVI_ORG_ID: '00D'}, {}],
      [{INPUT_MALYAVI_URL: ''}, {}]
    ]) {
      const errors = errorsOf(await run({...THROUGH_MALYAVI, ...env}, scenario));
      assert.equal(errors.length, 1);
      assert.match(errors[0], /^::error title=malyavi-refused::\S/);
    }

    for (const [env, scenario] of [
      [THROUGH_MALYAVI, {result: 'failed'}],
      [THROUGH_MALYAVI, {salesforce: {start: [503]}}],
      [THROUGH_MALYAVI, {salesforce: {status: Array(5).fill(500)}}],
      [WITH_KEY, {result: 'failed'}],
      [{}, {}]
    ]) {
      const errors = errorsOf(await run(env, scenario));
      assert.equal(errors.length, 1);
      assert.match(errors[0], /^::error::\S/);
    }
  });

  it('refuses a job without the identity permission before it asks anybody', async () => {
    const {INPUT_MALYAVI_ORG_ID, INPUT_MALYAVI_URL} = THROUGH_MALYAVI;
    const result = await run({INPUT_MALYAVI_ORG_ID, INPUT_MALYAVI_URL});
    assert.equal(result.code, 1);
    assert.match(result.summary, /id-token: write/);
    assert.equal(result.log.some((entry) => entry.malyavi || entry.salesforce), false);
  });
});

describe('a cancelled run through Malyavi', () => {
  const CANCELLED = {deployResult: {status: 'Canceling'}};

  it('cancels the deployment in the org when the script is stopped', async () => {
    const running = start(THROUGH_MALYAVI, {runs: -1});
    while (running.child.exitCode === null && !running.log().some((entry) => entry.salesforce?.startsWith('GET'))) {
      await new Promise((settle) => setTimeout(settle, 20));
    }
    running.child.kill('SIGTERM');
    const result = await running.done;
    assert.equal(result.code, 1);
    const [cancel] = toOrg(result, 'PATCH');
    assert.ok(cancel.salesforce.endsWith(`/${DEPLOY_ID}`));
    assert.deepEqual(cancel.body, CANCELLED);
    assert.deepEqual(tagWrites(result), []);
  });

  it('cancels it from the cleanup step when the script never got to, whatever `logout` says', async () => {
    const result = await run(
      {...THROUGH_MALYAVI, INPUT_LOGOUT: 'false', STATE_activeJobId: DEPLOY_ID}, {}, CLEANUP
    );
    assert.equal(result.code, 0);
    assert.deepEqual(toOrg(result, 'PATCH')[0].body, CANCELLED);
  });

  it('has nothing to do in the cleanup step after a run that finished', async () => {
    const result = await run(THROUGH_MALYAVI, {}, CLEANUP);
    assert.equal(result.code, 0);
    assert.deepEqual(result.log, []);
  });

  it('leaves a cancellation that failed on record, for the cleanup step', async () => {
    const running = await run({...THROUGH_MALYAVI, INPUT_WAIT_MINUTES: '0'}, {
      salesforce: {cancel: [500, 500]},
      runs: -1
    });
    assert.equal(running.code, 1);
    const lines = running.env.split('\n');
    assert.equal(lines[lines.findLastIndex((line) => line.startsWith('STATE_activeJobId')) + 1], DEPLOY_ID);
  });
});
