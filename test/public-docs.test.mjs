import {describe, it} from 'node:test';
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import assert         from 'node:assert/strict';

/**
 * What callers read and copy. Where Malyavi is belongs to the workflow file it
 * writes for an org: this repository is public and its releases cannot be
 * changed, so an address or a stage named in it would be there for good.
 */

const FILES = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], {encoding: 'utf8'})
  .split('\n').filter((path) => path && path !== 'test/public-docs.test.mjs');

/** Hosts that only a test or an example can name. */
const MADE_UP = /^malyavi\.(?:test|example)$/i;

/** A stage, as an input, a variable or an audience. */
const STAGE = /malyavi[-_]stage|inputs\.stage\b|malyavi-deployments-/i;

describe('what this repository says of Malyavi', () => {
  it('names no address of its', () => {
    for (const path of FILES) {
      const text = readFileSync(path, 'utf8');
      const hosts = [...text.matchAll(/https?:\/\/([\w.-]*malyavi[\w-]*\.[\w.-]+|[\w.-]+\.amazonaws\.com)/gi)].map(([, host]) => host);
      assert.deepEqual(hosts.filter((host) => !MADE_UP.test(host)), [], path);
    }
  });

  it('names no stage of its', () => {
    for (const path of FILES) {
      // "Staging" is also what is done to a change, in the code; what callers read has no such use for it.
      const named = path.endsWith('.mjs') ? STAGE : new RegExp(`${STAGE.source}|\\bstaging\\b`, 'i');
      assert.equal(readFileSync(path, 'utf8').match(named)?.[0], undefined, path);
    }
  });

  it('gives examples that call the workflows of this version', () => {
    const {version} = JSON.parse(readFileSync('package.json', 'utf8'));
    const calls = [...readFileSync('README.md', 'utf8').matchAll(/uses: malyavi\/salesforce-deploy-action\/\.github\/workflows\/(\S+)/g)];
    assert.deepEqual(calls.map(([, call]) => call), [`deploy.yml@v${version}`, `import.yml@v${version}`]);
  });

  it('requires the address of a caller of either workflow', () => {
    for (const path of ['.github/workflows/deploy.yml', '.github/workflows/import.yml']) {
      const [, input] = readFileSync(path, 'utf8').match(/^ {6}malyavi-url:\n((?: {8}.*\n)+)/m);
      assert.match(input, /required: true\n/, path);
      assert.doesNotMatch(input, /default:/, path);
    }
  });
});
