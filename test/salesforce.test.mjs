import {describe, it}  from 'node:test';
import assert          from 'node:assert/strict';
import {cancelCommand} from '../lib/salesforce.mjs';

/**
 * How a deployment is cancelled when the step is. The CLI refuses a flag it
 * does not know before it reaches the org, so one wrong flag left every
 * cancelled run's deployment running there.
 */

describe('cancelCommand', () => {
  it('names the job and the org and nothing the CLI refuses', () => {
    assert.deepEqual(
      cancelCommand('0Af000000000001AAA', 'main-target'),
      ['project', 'deploy', 'cancel', '--job-id', '0Af000000000001AAA', '--target-org', 'main-target']
    );
  });
});
