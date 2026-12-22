import {describe, it} from 'node:test';
import {readFileSync} from 'node:fs';
import assert         from 'node:assert/strict';

/**
 * What a customer reads. Their org is always on Malyavi's production, so the
 * input that says otherwise is there for Malyavi alone, and nothing public
 * tells them what else it takes.
 */

const DEFINITIONS = {
  'action.yml': 'malyavi-stage',
  'import/action.yml': 'malyavi-stage',
  '.github/workflows/deploy.yml': 'stage',
  '.github/workflows/import.yml': 'stage'
};

describe('Malyavi\'s stages', () => {
  it('are not in the README', () => {
    assert.doesNotMatch(readFileSync('README.md', 'utf8'), /\bstaging\b|`(?:malyavi-)?stage`/i);
  });

  it('are not described by an input, which still defaults to production', () => {
    for (const [path, name] of Object.entries(DEFINITIONS)) {
      const text = readFileSync(path, 'utf8');
      assert.doesNotMatch(text, /\bstaging\b/i, path);
      const [, input] = text.match(new RegExp(`^( +)${name}:\\n((?:\\1 +.*\\n)+)`, 'm')).slice(1);
      assert.match(input, /description: For Malyavi's own use\. Leave it out\.\n/, path);
      assert.match(input, /default: production\n/, path);
    }
  });
});
