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
      GITHUB_REPOSITORY: 'example/repository',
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

describe('the tag deployments start from, after an import', () => {
  const TAG = 'ci/deployed/main';
  const tip = () => pushed('rev-parse', 'main');
  const tagged = () => pushed('for-each-ref', '--format=%(objectname)', `refs/tags/${TAG}`);
  const deployed = (sha = git('rev-parse', 'HEAD')) => execFileSync('git', ['-C', origin, 'update-ref', `refs/tags/${TAG}`, sha]);
  const writes = ({log}) => log.filter((entry) => entry.github);
  const named = (summary) => [...summary.matchAll(/^- `(.+)`$/gm)].map(([, path]) => path);

  /** Commits a file as somebody working on the branch does. */
  const change = (path, text, message = 'change') => {
    write(path, text);
    git('add', '-A');
    git('commit', '--quiet', '-m', message);
    git('push', '--quiet', 'origin', 'main');
    return git('rev-parse', 'HEAD');
  };

  it('is made at the import\'s commit in a new repository, whose empty source directory is no metadata', () => {
    git('rm', '--quiet', '-r', 'force-app');
    write('force-app/.gitkeep', '');
    git('add', '-A');
    git('commit', '--quiet', '--amend', '-m', 'new');
    git('push', '--quiet', '--force', 'origin', 'main');
    const {status, output, summary} = run();
    assert.equal(status, 0, output);
    assert.equal(pushed('rev-list', '--count', 'main'), '2');
    assert.equal(tagged(), tip());
    assert.match(summary, new RegExp(`\`${TAG}\` now points at \`${tip().slice(0, 7)}\``));
    assert.deepEqual(named(summary), []);
  });

  it('is made there too when the repository held metadata before, and the summary names what the org may not have', () => {
    for (const name of ['C', 'D', 'E', 'F', 'G']) {
      write(`force-app/main/default/classes/${name}.cls`, name);
    }
    change('force-app/main/default/classes/Failed.cls', 'its deployment failed');
    const {summary} = run();
    assert.equal(tagged(), tip());
    assert.match(summary, /which may not have them\. They now count as deployed/);
    assert.deepEqual(named(summary), ['C', 'D', 'E', 'F', 'Failed'].map((name) => `force-app/main/default/classes/${name}.cls`));
    assert.match(summary, /^- and 1 more$/m);
  });

  it('moves to the import\'s commit when it was up to date, so what was imported is not deployed', () => {
    deployed();
    const {status, summary, output} = run();
    assert.equal(status, 0, output);
    assert.equal(tagged(), tip());
    assert.equal(pushed('show', '--no-patch', '--format=%an', TAG), 'github-actions[bot]');
    assert.deepEqual(named(summary), []);
  });

  it('moves past commits that change no metadata', () => {
    deployed();
    change('README.md', 'words');
    run();
    assert.equal(tagged(), tip());
  });

  it('stays when a change is waiting, which the summary names and the next deployment still carries', () => {
    const before = git('rev-parse', 'HEAD');
    deployed();
    change('force-app/main/default/classes/Waiting.cls', 'waiting');
    const {status, output, summary, ...ran} = run();
    assert.equal(status, 0, output);
    assert.equal(tagged(), before);
    assert.deepEqual(writes(ran), []);
    assert.match(summary, new RegExp(`\`${TAG}\` was not moved from \`${before.slice(0, 7)}\`.*waiting to be deployed`));
    assert.match(summary, /^- `force-app\/main\/default\/classes\/Waiting\.cls`$/m);
    assert.match(pushed('diff', '--name-only', TAG, 'main'), /Waiting\.cls/);
  });

  it('names five of the files that are waiting, and counts the rest', () => {
    deployed();
    for (const name of ['C', 'D', 'E', 'F', 'G', 'H', 'I']) {
      write(`force-app/main/default/classes/${name}.cls`, name);
    }
    change('force-app/main/default/classes/J.cls', 'J');
    const {summary} = run();
    assert.equal(summary.match(/^- `/gm).length, 5);
    assert.match(summary, /^- and 3 more$/m);
  });

  it('stays when a deletion is waiting', () => {
    const kept = change('force-app/main/default/classes/Old.cls', 'old');
    deployed();
    git('rm', '--quiet', 'force-app/main/default/classes/Old.cls');
    git('commit', '--quiet', '-m', 'delete');
    git('push', '--quiet', 'origin', 'main');
    assert.match(run().summary, /^- `.*Old\.cls`$/m);
    assert.equal(tagged(), kept);
  });

  it('moves when a waiting change was put back, which leaves nothing to deploy', () => {
    deployed();
    change('force-app/moved/classes/A.cls', 'mistake');
    change('force-app/moved/classes/A.cls', 'old A');
    run();
    assert.equal(tagged(), tip());
  });

  it('stays when a merge brought an old version back, though no commit names the file', () => {
    const base = git('rev-parse', 'HEAD');
    const live = change('force-app/main/default/classes/Live.cls', 'live');
    deployed();
    git('switch', '--quiet', '--create', 'side', base);
    git('commit', '--quiet', '--allow-empty', '-m', 'side');
    git('merge', '--quiet', '--strategy=ours', '-m', 'merge', 'main');
    git('switch', '--quiet', '--force-create', 'main');
    git('push', '--quiet', 'origin', 'main');
    assert.deepEqual(named(run().summary), ['force-app/main/default/classes/Live.cls']);
    assert.equal(tagged(), live);
  });

  it('is made when there is nothing to commit, for a repository imported before imports moved it', () => {
    run();
    execFileSync('git', ['-C', origin, 'update-ref', '-d', `refs/tags/${TAG}`]);
    const {status, output} = run();
    assert.equal(status, 0, output);
    assert.match(output, /Nothing to commit/);
    assert.equal(tagged(), tip());
  });

  it('catches up with nothing to commit when only earlier imports are after it', () => {
    const old = git('rev-parse', 'HEAD');
    run();
    run({files: {...ORG.files, ApexClass: {'classes/A.cls': 'newer A', 'classes/B.cls': 'B'}}});
    deployed(old);
    run({files: {...ORG.files, ApexClass: {'classes/A.cls': 'newer A', 'classes/B.cls': 'B'}}});
    assert.equal(tagged(), tip());
    assert.equal(pushed('rev-list', '--count', 'main'), '3');
  });

  it('stays with nothing to commit when a change is waiting', () => {
    run();
    const imported = tagged();
    change('force-app/main/default/classes/Waiting.cls', 'waiting');
    const {output, summary} = run();
    assert.match(output, /Nothing to commit/);
    assert.deepEqual(named(summary), ['force-app/main/default/classes/Waiting.cls']);
    assert.equal(tagged(), imported);
  });

  it('moves past a change somebody made that the org has already', () => {
    deployed();
    change('force-app/main/default/classes/B.cls', 'B');
    const {summary} = run();
    assert.equal(tagged(), tip());
    assert.deepEqual(named(summary), []);
  });

  it('moves past a change the import undid, which no deployment would carry, and names it', () => {
    const before = git('rev-parse', 'HEAD');
    deployed();
    change('force-app/moved/classes/A.cls', 'its deployment failed');
    const {summary} = run();
    assert.equal(tagged(), tip());
    assert.match(summary, new RegExp(`changed on the branch since \`${before.slice(0, 7)}\`.*make that change again`));
    assert.deepEqual(named(summary), ['force-app/moved/classes/A.cls']);
  });

  it('stays when what is waiting is an import from another org', () => {
    const before = git('rev-parse', 'HEAD');
    deployed();
    run({files: {...ORG.files, ApexClass: {'classes/Sandbox.cls': 'only there'}}}, {GITHUB_REF: 'refs/heads/sandbox'});
    git('push', '--quiet', 'origin', 'HEAD:main');
    const {status, output, summary} = run();
    assert.equal(status, 0, output);
    assert.equal(tagged(), before);
    assert.deepEqual(named(summary), ['force-app/main/default/classes/Sandbox.cls']);
  });

  it('moves past a file removed from a bundle because the org\'s is without it', () => {
    change('force-app/main/default/lwc/panel/gone.js', 'gone from the org');
    deployed();
    run({files: {...ORG.files, ApexClass: {'lwc/panel/panel.js': 'panel'}}});
    assert.match(pushed('diff', '--name-status', `${TAG}^`, 'main'), /^D\t.*gone\.js$/m);
    assert.equal(tagged(), tip());
  });

  it('stays when the file it would vouch for was written by a read that then failed', () => {
    const before = git('rev-parse', 'HEAD');
    deployed();
    const {status, summary} = run({files: {...ORG.files, ApexClass: {'classes/A.cls': 'half'}}});
    assert.equal(status, 0);
    assert.match(summary, /ApexClass \| not written/);
    assert.match(summary, /was not moved from/);
    assert.equal(tagged(), before);
  });

  it('is left to a deployment that finished meanwhile, and nothing is committed over what it deployed', () => {
    deployed();
    const live = change('force-app/moved/classes/A.cls', 'being deployed');
    const {status, output, ...ran} = run({deploys: live});
    assert.equal(status, 1);
    assert.match(output, /::error::A deployment from this branch finished while the import ran.*Run the import again\./);
    assert.equal(tip(), live);
    assert.equal(tagged(), live);
    assert.deepEqual(writes(ran), []);
  });

  it('counts a change waiting though its message is that of an import', () => {
    const before = git('rev-parse', 'HEAD');
    deployed();
    change('force-app/main/default/classes/Mine.cls', 'mine', 'Import the org\'s existing customizations [skip ci]');
    run();
    assert.equal(tagged(), before);
  });

  it('never goes back, when a later commit was deployed while the import ran', () => {
    run();
    const imported = git('rev-parse', 'HEAD');
    const later = change('force-app/main/default/classes/Later.cls', 'later');
    deployed(later);
    git('reset', '--quiet', '--hard', imported);
    const {output, summary} = run();
    assert.match(output, /Nothing to commit/);
    assert.match(summary, /was not moved: it points at .* newer than this import/);
    assert.equal(tagged(), later);
  });

  it('says so and writes nothing when it is there already', () => {
    run();
    const {summary, ...ran} = run();
    assert.match(summary, /already points at/);
    assert.deepEqual(writes(ran), []);
  });

  it('is replaced when it is not in the branch\'s history, as a deployment would ignore it', () => {
    const lost = change('force-app/main/default/classes/Lost.cls', 'lost');
    deployed();
    git('reset', '--quiet', '--hard', 'HEAD^');
    git('push', '--quiet', '--force', 'origin', 'main');
    const {summary} = run();
    assert.match(summary, new RegExp(`It pointed at \`${lost.slice(0, 7)}\`, which is not in this branch's history`));
    assert.equal(tagged(), tip());
  });

  it('stays when the branch refuses the import\'s commit, and when nothing could be read', () => {
    const before = git('rev-parse', 'HEAD');
    deployed();
    const unread = run({types: [{name: 'ApexClass'}], refuse: {ApexClass: 'Denied'}});
    assert.equal(unread.status, 1);
    assert.deepEqual(writes(unread), []);

    writeFileSync(join(origin, 'hooks/pre-receive'), '#!/bin/sh\necho protected >&2\nexit 1\n', {mode: 0o755});
    const refused = run();
    assert.equal(refused.status, 1);
    assert.deepEqual(writes(refused), []);
    assert.doesNotMatch(refused.summary, /next deployment/);
    assert.equal(tagged(), before);
  });

  it('stays, in a run that still succeeds, when the history is missing or GitHub refuses', () => {
    const before = git('rev-parse', 'HEAD');
    deployed();
    const refused = run({tagless: true});
    assert.equal(refused.status, 0, refused.output);
    assert.match(refused.summary, /could not be moved/);
    assert.equal(tagged(), before);

    git('update-ref', 'refs/heads/shallow', 'HEAD');
    writeFileSync(join(repo, '.git/shallow'), `${git('rev-parse', 'HEAD')}\n`);
    const shallow = run();
    assert.equal(shallow.status, 0, shallow.output);
    assert.match(shallow.output, /::warning::Could not tell what ci\/deployed\/main records.*fetch-depth: 0/);
    rmSync(join(repo, '.git/shallow'));

    assert.deepEqual(writes(shallow), []);
    assert.equal(tagged(), before);
  });

  it('is read before the org is, so a repository that cannot be reached stops the run at once', () => {
    git('remote', 'set-url', 'origin', join(root, 'nowhere.git'));
    const {status, log} = run();
    assert.equal(status, 1);
    assert.equal(log.some(({ask}) => ask), false);
  });

  it('is named after the branch, slashes and all', () => {
    git('switch', '--quiet', '--create', 'release/next');
    git('push', '--quiet', 'origin', 'release/next');
    run({}, {GITHUB_REF: 'refs/heads/release/next'});
    assert.equal(pushed('rev-parse', 'ci/deployed/release/next'), pushed('rev-parse', 'release/next'));
    assert.equal(tagged(), '');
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
