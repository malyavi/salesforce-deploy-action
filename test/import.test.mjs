import {after, before, beforeEach, describe, it}                                 from 'node:test';
import {execFileSync, spawnSync}                                                 from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir}                                                                  from 'node:os';
import {delimiter, dirname, join, resolve}                                       from 'node:path';
import {pathToFileURL}                                                           from 'node:url';
import assert                                                                    from 'node:assert/strict';
import {ACCESS_TOKEN, MALYAVI_URL, ORG_ID}                                       from './fixtures/org.mjs';

/**
 * The whole import, run as the action's step runs it over a repository with a
 * branch to push to: what it asks the org for, what it commits, and what one
 * type, every type or Malyavi refusing does to the run.
 */

const FIXTURES = resolve('test/fixtures');
const SCRIPT = resolve('scripts/import.mjs');

const ORG = {
  types: [
    {name: 'CustomObject', children: ['CustomField', 'ListView']},
    {name: 'SharingRules', children: ['SharingOwnerRule', 'SharingCriteriaRule']},
    {name: 'ApexClass'},
    {name: 'Report', inFolder: true},
    {name: 'CustomMetadata'},
    {name: 'Profile'},
    {name: 'AccountSettings'}
  ],
  lists: {
    CustomObject: ['Account', 'Deal__c', 'Key__mdt', {name: 'pkg__Thing__c', namespace: 'pkg', state: 'installed'}],
    CustomField: ['Account.Name', 'Account.Tier__c'],
    SharingRules: ['Account'],
    SharingOwnerRule: ['Account.O1'],
    SharingCriteriaRule: ['Account.C1'],
    ApexClass: ['A', 'B', {name: 'Managed', namespace: 'pkg', state: 'installed'}],
    ReportFolder: ['Sales &amp; Ops'],
    'Report/Sales &amp; Ops': ['Sales &amp; Ops/Won'],
    CustomMetadata: ['Key.Secret'],
    Profile: ['Admin']
  },
  files: {
    ApexClass: {'classes/A.cls': 'new A', 'classes/B.cls': 'B'},
    SharingRules: {'sharingRules/Account.sharingRules-meta.xml': 'O1 C1'}
  }
};

let root;
let origin;
let repo;
let runs = 0;

const git = (...args) => execFileSync('git', args, {cwd: repo, stdio: 'pipe', encoding: 'utf8'}).trim();
const write = (path, text) => {
  mkdirSync(dirname(join(repo, path)), {recursive: true});
  writeFileSync(join(repo, path), text);
};

before(() => {
  root = mkdtempSync(join(tmpdir(), 'import-'));
});
after(() => rmSync(root, {recursive: true, force: true}));

beforeEach(() => {
  const dir = mkdtempSync(join(root, 'case-'));
  origin = join(dir, 'origin.git');
  repo = join(dir, 'repo');
  execFileSync('git', ['init', '--quiet', '--bare', '--initial-branch=main', origin]);
  execFileSync('git', ['init', '--quiet', '--initial-branch=main', repo]);
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  git('remote', 'add', 'origin', origin);
  write('sfdx-project.json', JSON.stringify({packageDirectories: [{path: 'force-app'}]}));
  write('force-app/moved/classes/A.cls', 'old A');
  git('add', '-A');
  git('commit', '--quiet', '-m', 'base');
  git('push', '--quiet', 'origin', 'main');
});

/**
 * Runs the import.
 *
 * @param {object} [org] What the org differs in
 * @param {object} [env] What the environment does
 * @return {{ status: number, output: string, summary: string, log: object[] }} How it ended
 */
function run(org = {}, env = {}) {
  runs += 1;
  const at = (name) => join(root, `${name}-${runs}`);
  mkdirSync(at('temp'));
  const {status, stdout, stderr} = spawnSync(process.execPath, [
    '--import', pathToFileURL(join(FIXTURES, 'import-network.mjs')).href, SCRIPT
  ], {
    cwd: repo,
    encoding: 'utf8',
    env: {
      PATH: [join(FIXTURES, 'bin'), process.env.PATH].join(delimiter),
      HOME: root,
      NODE_PATH: join(FIXTURES, 'library'),
      RUNNER_TEMP: at('temp'),
      FAKE_LOG: at('log'),
      FAKE_ORG: JSON.stringify({...ORG, ...org}),
      GITHUB_STEP_SUMMARY: at('summary'),
      GITHUB_REF: 'refs/heads/main',
      GITHUB_TOKEN: 'the-job-token',
      ACTIONS_ID_TOKEN_REQUEST_URL: 'https://identity.test/token?api-version=2',
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'request-token',
      INPUT_MALYAVI_ORG_ID: ORG_ID,
      INPUT_MALYAVI_URL: MALYAVI_URL,
      INPUT_SF_CLI_VERSION: '1.2.3',
      ...env
    }
  });
  const read = (path) => (existsSync(path) ? readFileSync(path, 'utf8') : '');
  return {
    status,
    output: stdout + stderr,
    summary: read(at('summary')),
    log: read(at('log')).split('\n').filter(Boolean).map((line) => JSON.parse(line))
  };
}

const pushed = (...args) => execFileSync('git', ['-C', origin, ...args], {encoding: 'utf8'}).trim();

describe('an import', () => {
  it('commits what the org holds to the branch, each file where the repository keeps it', () => {
    const {status, output, summary} = run();
    assert.equal(status, 0, output);
    assert.deepEqual(pushed('show', '--name-only', '--format=', 'main').split('\n').sort(), [
      'force-app/main/default/classes/B.cls',
      'force-app/main/default/sharingRules/Account.sharingRules-meta.xml',
      'force-app/moved/classes/A.cls'
    ]);
    assert.equal(pushed('show', 'main:force-app/moved/classes/A.cls'), 'new A');
    assert.equal(pushed('show', '--no-patch', '--format=%an|%s|%b', 'main'),
      'github-actions[bot]|Import the org\'s existing customizations [skip ci]|' +
      '10 components read from https://example.my.salesforce.com by Malyavi AI Automation.');
    assert.match(summary, /^## Imported 10 components\n/);
    assert.match(summary, /\| ApexClass \| 2 \|/);
  });

  it('commits nothing when it is run again and nothing changed', () => {
    run();
    const tip = pushed('rev-parse', 'main');
    const {status, output} = run();
    assert.equal(status, 0, output);
    assert.match(output, /Nothing to commit/);
    assert.equal(pushed('rev-parse', 'main'), tip);
  });

  it('commits only what changed when something did', () => {
    run();
    run({files: {...ORG.files, ApexClass: {'classes/A.cls': 'new A', 'classes/B.cls': 'newer B'}}});
    assert.equal(pushed('show', '--name-only', '--format=', 'main'), 'force-app/main/default/classes/B.cls');
  });

  it('asks for the org\'s own components alone, one type at a time and rules with the file they share', () => {
    const retrieved = run().log.filter((entry) => entry.retrieves);
    assert.deepEqual(retrieved.map(({retrieves, members}) => [retrieves, members]), [
      [['CustomObject'], ['Deal__c', 'Key__mdt']],
      [['CustomField'], ['Account.Tier__c']],
      [['SharingRules', 'SharingOwnerRule', 'SharingCriteriaRule'], ['Account', 'Account.O1', 'Account.C1']],
      [['ApexClass'], ['A', 'B']],
      [['Report'], ['Sales &amp; Ops', 'Sales &amp; Ops/Won']]
    ]);
  });

  it('never lists custom metadata records, profiles or settings', () => {
    const listed = run().log.filter(({call}) => call === 'listMetadata').map(({type}) => type);
    for (const type of ['CustomMetadata', 'Profile', 'AccountSettings']) {
      assert.equal(listed.includes(type), false, type);
    }
  });

  it('asks for a new proof before every request, and sends it in the envelope alone', () => {
    const {log, output} = run();
    const calls = log.filter(({call}) => call);
    const asks = log.filter(({ask}) => ask);
    assert.equal(asks.length, calls.length);
    assert.ok(asks.every(({ask}) => ask.operation === 'metadata_read'));
    assert.equal(new Set(calls.map(({proof}) => proof)).size, calls.length);
    assert.ok(calls.every(({token, authorization}) => token === ACCESS_TOKEN && authorization === undefined));
    assert.equal(output.replaceAll(`::add-mask::${ACCESS_TOKEN}`, '').includes(ACCESS_TOKEN), false);
  });

  it('sends the token only to the address it is made out to, which is the one given', () => {
    const {log} = run();
    assert.deepEqual([...new Set(log.filter(({ask}) => ask).map(({malyavi}) => malyavi))], [MALYAVI_URL]);
    assert.deepEqual([...new Set(log.filter(({identity}) => identity).map(({identity}) => identity))], [MALYAVI_URL]);
  });

  it('follows no redirect, and sends the org\'s token to no address that is not Salesforce\'s', () => {
    for (const [org, message] of [
      [{redirect: 'https://elsewhere.test/v1/deployments/requests'}, /answered with a redirect \(307\)/],
      [{orgUrl: 'https://elsewhere.test'}, /is not Salesforce's/]
    ]) {
      const {status, output, log} = run(org);
      assert.equal(status, 1);
      assert.match(output, message);
      assert.equal(log.filter(({ask}) => ask).length, 1);
      assert.equal(log.some(({call}) => call), false);
    }
  });

  it('goes on with a new token when the first has ended', () => {
    const {status, log} = run({stale: 1});
    assert.equal(status, 0);
    assert.deepEqual(log.filter(({ask}) => ask).slice(0, 3).map(({ask}) => ask.token_refused), [undefined, true, undefined]);
  });

  it('gives neither the CLI nor its library the job\'s tokens, and installs the CLI outside the repository', () => {
    const {log} = run();
    const converts = log.filter((entry) => entry.converts);
    assert.equal(converts.length, 5);
    assert.ok([...converts, ...log.filter(({sf}) => sf)].every(({holds}) => holds.length === 0));
    assert.deepEqual(log.find(({npm}) => npm), {
      npm: ['install', '--global', '--no-fund', '--no-audit', '@salesforce/cli@1.2.3'], from: []
    });
  });

  it('writes a project file for a repository without one, and does not commit it', () => {
    git('rm', '--quiet', '-r', 'sfdx-project.json', 'force-app');
    git('commit', '--quiet', '-m', 'bare');
    const {status, output} = run({}, {INPUT_SOURCE_DIRS: 'src, more'});
    assert.equal(status, 0, output);
    assert.deepEqual(JSON.parse(readFileSync(join(repo, 'sfdx-project.json'), 'utf8')).packageDirectories, [
      {path: 'src', default: true}, {path: 'more', default: false}
    ]);
    assert.deepEqual(pushed('ls-tree', '--name-only', 'main').split('\n'), ['src']);
  });
});

describe('an import that cannot read everything', () => {
  it('reports a type whose retrieve failed, and imports the rest', () => {
    const {status, summary, output} = run({refuse: {CustomField: 'Too many | files'}});
    assert.equal(status, 0, output);
    assert.match(summary, /\| CustomField \| not read: Too many \/ files \|/);
    assert.match(summary, /^## Imported 9 components\n/);
    assert.equal(pushed('show', 'main:force-app/main/default/classes/B.cls'), 'B');
  });

  it('reports a type that cannot be listed, and one that cannot be written', () => {
    const {status, summary} = run({
      unlisted: {Report: 'unused', ReportFolder: 'Unknown type'},
      files: {...ORG.files, CustomObject: {'objects/Deal__c.object': 'unwritable'}}
    });
    assert.equal(status, 0);
    assert.match(summary, /\| Report \| not listed: INVALID_TYPE: Unknown type \|/);
    assert.match(summary, /\| CustomObject \| not written: Component conversion failed: objects\/Deal__c\.object \|/);
  });

  it('leaves a file alone when one of the types that share it cannot be listed', () => {
    const path = 'force-app/main/default/sharingRules/Account.sharingRules-meta.xml';
    run();
    for (const unlisted of ['SharingRules', 'SharingCriteriaRule']) {
      const {status, summary, log} = run({
        unlisted: {[unlisted]: 'Not now'}, files: {...ORG.files, SharingOwnerRule: {'sharingRules/Account.sharingRules-meta.xml': 'O1'}}
      });
      assert.equal(status, 0);
      assert.equal(pushed('show', `main:${path}`), 'O1 C1');
      assert.equal(log.some(({retrieves}) => retrieves?.some((name) => name.startsWith('Sharing'))), false);
      assert.match(summary, new RegExp(`\\| ${unlisted} \\| not listed: INVALID_TYPE: Not now \\|`));
      assert.match(summary, new RegExp(`\\| SharingOwnerRule \\| not read: kept in one file with ${unlisted}, which could not be listed \\|`));
    }
  });

  it('leaves out only the folder that cannot be listed, and names it', () => {
    const lists = {...ORG.lists, ReportFolder: ['Bad', 'Good'], 'Report/Good': ['Good/Won']};
    const {status, summary, log} = run({lists, unlisted: {'Report/Bad': 'No access'}});
    assert.equal(status, 0);
    assert.deepEqual(log.find(({retrieves}) => retrieves?.includes('Report')).members, ['Good', 'Good/Won']);
    assert.match(summary, /\| Report in Bad \| not listed: INVALID_TYPE: No access \|/);
    assert.match(summary, /\| Report \| 2 \|/);
  });

  it('keeps reading a retrieve after a reading that failed', () => {
    const {status, summary} = run({unread: 4});
    assert.equal(status, 0);
    assert.match(summary, /^## Imported 10 components\n/);
  });

  it('waits out an outage of Malyavi, and gives up on one that lasts', () => {
    const {status, summary} = run({outage: {after: 12, asks: 9}});
    assert.equal(status, 0);
    assert.match(summary, /^## Imported 10 components\n/);

    const lasting = run({outage: {after: 12, asks: 10}});
    assert.equal(lasting.status, 1);
    assert.match(lasting.output, /::error title=malyavi-refused::Malyavi is down\./);
  });

  it('fails with the first reason when nothing could be read', () => {
    const {status, output} = run({types: [{name: 'ApexClass'}, {name: 'Flow'}], unlisted: {Flow: 'No'}, refuse: {ApexClass: 'Denied'}});
    assert.equal(status, 1);
    assert.match(output, /::error::Nothing could be read from the org; 2 reads were refused\. First: ApexClass: Denied/);
    assert.equal(pushed('rev-list', '--count', 'main'), '1');
  });

  it('stops at once, in Malyavi\'s words, when Malyavi declines', () => {
    const {status, output, summary, log} = run({malyavi: {error: 'workflow_not_recognized', message: 'Not a workflow of ours.'}});
    assert.equal(status, 1);
    assert.match(output, /::error title=malyavi-refused::Not a workflow of ours\./);
    assert.match(summary, /Not a workflow of ours\./);
    assert.equal(log.filter(({ask}) => ask).length, 1);
    assert.equal(log.some(({call}) => call), false);
  });

  it('says to run again when the branch moved meanwhile', () => {
    const other = join(dirname(repo), 'other');
    execFileSync('git', ['clone', '--quiet', origin, other], {stdio: 'pipe'});
    execFileSync('git', ['-C', other, '-c', 'user.name=o', '-c', 'user.email=o@o', 'commit', '--quiet', '--allow-empty', '-m', 'other']);
    execFileSync('git', ['-C', other, 'push', '--quiet', 'origin', 'main'], {stdio: 'pipe'});
    const {status, output} = run();
    assert.equal(status, 1);
    assert.match(output, /::error::The branch was changed while the import ran/);
  });
});

describe('an import that should not start', () => {
  const refused = (env, message) => {
    const {status, output, log} = run({}, env);
    assert.equal(status, 1);
    assert.match(output, message);
    assert.deepEqual(log, []);
  };

  it('refuses a run without an org, an address for Malyavi, a branch, an identity or a sound version', () => {
    refused({INPUT_MALYAVI_ORG_ID: ''}, /::error title=malyavi-refused::The `malyavi-org-id` input is required/);
    refused({INPUT_MALYAVI_ORG_ID: '', INPUT_MALYAVI_URL: ''}, /::error title=malyavi-refused::The `malyavi-org-id` input is required/);
    refused({INPUT_MALYAVI_URL: ''}, /::error title=malyavi-refused::The `malyavi-url` input is required/);
    refused({INPUT_MALYAVI_URL: 'http://malyavi.test'}, /::error title=malyavi-refused::.* must be an https address/);
    refused({GITHUB_REF: 'refs/tags/v1'}, /::error::.*run it on a branch/);
    refused({ACTIONS_ID_TOKEN_REQUEST_URL: ''}, /::error title=malyavi-refused::.*id-token: write/);
    refused({INPUT_API_VERSION: '68.0</m:version>'}, /must be a version such as 68\.0/);
  });

  it('refuses a source directory outside the repository', () => {
    const {status, output, log} = run({}, {INPUT_SOURCE_DIRS: '../elsewhere'});
    assert.equal(status, 1);
    assert.match(output, /does not lead to a file of this repository/);
    assert.equal(log.some(({ask}) => ask), false);
  });
});
