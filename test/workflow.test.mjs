import {after, before, describe, it}                                  from 'node:test';
import {existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {spawnSync}                                                    from 'node:child_process';
import {tmpdir}                                                       from 'node:os';
import {join}                                                         from 'node:path';
import assert                                                         from 'node:assert/strict';

/**
 * The published workflow. Its rules are what a proof from Malyavi rests on, so
 * they are read off the file itself; and its script is cut out of it and run
 * as the runner runs it.
 */

const ACTION = 'malyavi/salesforce-deploy-action';
const WORKFLOW = readFileSync('.github/workflows/deploy.yml', 'utf8');
const {version} = JSON.parse(readFileSync('package.json', 'utf8'));

/** The file without its comments. */
const CODE = WORKFLOW.split('\n').filter((line) => !/^\s*#/.test(line)).join('\n');
const [, JOBS] = CODE.split(/^jobs:$/m);

/** The step that runs this action, to the end of the file. */
const STEP = CODE.slice(CODE.indexOf(`uses: ${ACTION}@`));

/** What the step hands the action. */
const GIVEN = Object.fromEntries([...STEP.matchAll(/^ {10}([\w-]+): (.+)$/gm)].map(([, name, value]) => [name, value]));

describe('the published workflow', () => {
  it('names this action by the release it is part of, and every other by a commit', () => {
    const uses = [...CODE.matchAll(/uses: (\S+)@(\S+)/g)].map(([, name, ref]) => ({name, ref}));
    assert.deepEqual(uses.map(({name}) => name), ['actions/setup-node', 'actions/checkout', ACTION]);
    for (const {name, ref} of uses) {
      if (name === ACTION) {
        assert.equal(ref, `v${version}`);
      } else {
        assert.match(ref, /^[0-9a-f]{40}$/, name);
      }
    }
  });

  it('pins the CLI and its plugin to a version', () => {
    assert.match(GIVEN['sf-cli-version'], /^\d+\.\d+\.\d+$/);
    assert.match(GIVEN['sgd-version'], /^\d+\.\d+\.\d+$/);
  });

  it('is one job, which may move the tag and ask for a proof and nothing else', () => {
    assert.match(CODE, /^permissions: { ?}$/m);
    assert.deepEqual([...JOBS.matchAll(/^ {2}([\w-]+):$/gm)].map(([, name]) => name), ['deploy']);
    const permissions = JOBS.match(/^ {4}permissions:\n((?: {6}\S.*\n)+)/m)[1].trim().split(/\n\s*/);
    assert.deepEqual(permissions, ['contents: write', 'id-token: write']);
  });

  it('runs none of the repository\'s code, and keeps no git credential beside it', () => {
    assert.doesNotMatch(JOBS, /\b(?:npm|npx|yarn|pnpm|jest|node_modules)\b/);
    assert.doesNotMatch(JOBS, /actions\/cache|(?<!package-manager-)cache: /);
    assert.doesNotMatch(JOBS, /node (?!- <<)|\bbash\b|\bsh\b|source /);
    assert.match(JOBS, /uses: actions\/checkout@.*\n {8}with:\n {10}fetch-depth: 0\n {10}persist-credentials: false\n/);
    assert.doesNotMatch(CODE, /secrets\.|\bvars\./);
  });

  it('takes these inputs and no others, and writes none of them into a script', () => {
    const inputs = CODE.split(/^ {4}inputs:$/m)[1].split(/^\S/m)[0];
    assert.deepEqual([...inputs.matchAll(/^ {6}([\w-]+):$/gm)].map(([, name]) => name),
      ['org-id', 'malyavi-url', 'source-dirs', 'test-level', 'api-version']);
    const blocks = [...CODE.matchAll(/^( *)run: \|\n((?:\1 {2}.*\n|\s*\n)+)/gm)].map(([, , text]) => text);
    assert.equal(blocks.length, 1);
    assert.ok(blocks.every((text) => !text.includes('${{')));
  });

  it('deploys the commit that was pushed, for real, and lets no input say otherwise', () => {
    const fromInputs = Object.entries(GIVEN).filter(([, value]) => value.includes('inputs.')).map(([name]) => name);
    assert.deepEqual(fromInputs.sort(), ['malyavi-org-id', 'malyavi-url', 'source-dirs', 'test-level']);
    for (const name of ['head-sha', 'base-sha', 'check-only', 'mode', 'anchor-tag', 'move-anchor', 'instance-url']) {
      assert.equal(name in GIVEN, false, name);
    }
    assert.equal(GIVEN['before-sha'], '${{ github.event.before }}');
    assert.doesNotMatch(JOBS.match(/uses: actions\/checkout@[\s\S]*?(?=\n {6}- )/)[0], /\bref:|repository:/);
  });

  it('names the environment after the branch, as the validation it promotes does', () => {
    assert.equal(GIVEN.environment, '${{ github.ref_name }}');
    assert.equal(GIVEN['quick-deploy'], '\'true\'');
  });

  it('queues behind a deployment in progress rather than cutting it short', () => {
    assert.match(CODE, /^concurrency:\n {2}group: malyavi-published-deploy-\${{ github\.ref }}\n {2}cancel-in-progress: false$/m);
  });

  it('keeps the job\'s name, which the org looks for', () => {
    assert.match(JOBS, /^ {4}name: Deploy to the org$/m);
  });
});

describe('the project file for a repository without one', () => {
  const env = {SOURCE_DIRS: 'force-app, "}; evil\nother', API_VERSION: '68.0'};
  let dir;
  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'workflow-'));
  });
  after(() => rmSync(dir, {recursive: true, force: true}));

  /** Runs the inline script in a directory of its own, and reads the project file it leaves. */
  function projectFile(existing) {
    const [, text] = WORKFLOW.match(/node - <<'PROJECT'\n([\s\S]*?)\n {10}PROJECT\n/);
    const cwd = mkdtempSync(join(dir, 'run-'));
    const path = join(cwd, 'sfdx-project.json');
    if (existing) {
      writeFileSync(path, existing);
    }
    const {status, stderr} = spawnSync(process.execPath, ['-'], {
      cwd, input: text.replace(/^ {10}/gm, ''), encoding: 'utf8', env: {PATH: process.env.PATH, ...env}
    });
    assert.equal(status, 0, stderr);
    assert.ok(existsSync(path));
    return readFileSync(path, 'utf8');
  }

  it('holds the source directories as data', () => {
    const project = JSON.parse(projectFile());
    assert.deepEqual(project.packageDirectories, [
      {path: 'force-app', default: true}, {path: '"}; evil', default: false}, {path: 'other', default: false}
    ]);
    assert.equal(project.sourceApiVersion, '68.0');
  });

  it('leaves one that is there alone', () => {
    assert.equal(projectFile('theirs'), 'theirs');
  });
});
