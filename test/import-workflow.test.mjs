import {describe, it} from 'node:test';
import {readFileSync} from 'node:fs';
import assert         from 'node:assert/strict';

/**
 * The published import workflow and the action it runs. Malyavi signs a wider
 * proof for this file than for the deploy workflow, so its rules are read off
 * it in the same way.
 */

const ACTION = 'malyavi/salesforce-deploy-action/import';
const withoutComments = (path) => readFileSync(path, 'utf8').split('\n').filter((line) => !/^\s*#/.test(line)).join('\n');
const CODE = withoutComments('.github/workflows/import.yml');
const DEPLOY = withoutComments('.github/workflows/deploy.yml');
const DEFINITION = readFileSync('import/action.yml', 'utf8');
const {version} = JSON.parse(readFileSync('package.json', 'utf8'));
const [, JOBS] = CODE.split(/^jobs:$/m);

const usesIn = (text) => [...text.matchAll(/uses: (\S+)@(\S+)/g)].map(([, name, ref]) => ({name, ref}));
const given = Object.fromEntries([...CODE.slice(CODE.indexOf(`uses: ${ACTION}@`)).matchAll(/^ {10}([\w-]+): (.+)$/gm)]
  .map(([, name, value]) => [name, value]));

describe('the published import workflow', () => {
  it('names this action by the release it is part of, and the others by the commits the deploy workflow does', () => {
    const uses = usesIn(CODE);
    assert.deepEqual(uses.map(({name}) => name), ['actions/setup-node', 'actions/checkout', ACTION]);
    assert.equal(uses.pop().ref, `v${version}`);
    assert.deepEqual(uses, usesIn(DEPLOY).slice(0, 2));
  });

  it('pins the CLI to the version the deploy workflow does', () => {
    assert.match(given['sf-cli-version'], /^\d+\.\d+\.\d+$/);
    assert.equal(given['sf-cli-version'], DEPLOY.match(/sf-cli-version: (\S+)/)[1]);
  });

  it('is one job, which may commit and ask for a proof and nothing else', () => {
    assert.match(CODE, /^permissions: { ?}$/m);
    assert.deepEqual([...JOBS.matchAll(/^ {2}([\w-]+):$/gm)].map(([, name]) => name), ['import']);
    const permissions = JOBS.match(/^ {4}permissions:\n((?: {6}\S.*\n)+)/m)[1].trim().split(/\n\s*/);
    assert.deepEqual(permissions, ['contents: write', 'id-token: write']);
  });

  it('has no script of its own, no secret and no git credential on disk', () => {
    assert.doesNotMatch(JOBS, /\brun:/);
    assert.doesNotMatch(CODE, /secrets\.|\bvars\.|actions\/cache|(?<!package-manager-)cache: /);
    assert.match(JOBS, /uses: actions\/checkout@.*\n {8}with:\n {10}ref: \${{ github\.ref }}\n {10}fetch-depth: 0\n {10}persist-credentials: false\n/);
  });

  it('checks out the history, without which a change waiting to be deployed cannot be seen', () => {
    assert.match(JOBS, /uses: actions\/checkout@.*\n {8}with:\n(?: {10}.*\n)* {10}fetch-depth: 0\n/);
  });

  it('takes these inputs and no others, and none decides the branch, the org\'s address or a command', () => {
    const inputs = CODE.split(/^ {4}inputs:$/m)[1].split(/^\S/m)[0];
    assert.deepEqual([...inputs.matchAll(/^ {6}([\w-]+):$/gm)].map(([, name]) => name),
      ['org-id', 'malyavi-url', 'source-dirs', 'api-version']);
    assert.deepEqual(given, {
      'malyavi-org-id': '${{ inputs.org-id }}',
      'malyavi-url': '${{ inputs.malyavi-url }}',
      'source-dirs': '${{ inputs.source-dirs }}',
      'api-version': '${{ inputs.api-version }}',
      'sf-cli-version': given['sf-cli-version']
    });
  });

  it('queues behind an import in progress', () => {
    assert.match(CODE, /^concurrency:\n {2}group: malyavi-published-import-\${{ github\.ref }}\n {2}cancel-in-progress: false$/m);
  });
});

describe('the import action', () => {
  it('hands every input to the script through the environment', () => {
    const [head, runs] = DEFINITION.split(/^runs:$/m);
    const inputs = [...head.split(/^inputs:$/m)[1].matchAll(/^ {2}([\w-]+):$/gm)].map(([, name]) => name);
    for (const name of inputs.filter((one) => one !== 'github-token')) {
      assert.ok(runs.includes(`INPUT_${name.replaceAll('-', '_').toUpperCase()}: \${{ inputs.${name} }}`), name);
    }
    assert.ok(runs.includes('GITHUB_TOKEN: ${{ inputs.github-token }}'));
    assert.deepEqual([...runs.matchAll(/^ +run: (.*)$/gm)].map(([, text]) => text), ['node "$GITHUB_ACTION_PATH/../scripts/import.mjs"']);
  });
});
