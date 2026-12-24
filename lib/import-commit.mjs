import {mask} from './core.mjs';
import {run}  from './exec.mjs';

/** Who the commit is by: the account GitHub shows for a workflow's own work. */
const AUTHOR = [
  '-c', 'user.name=github-actions[bot]',
  '-c', 'user.email=41898282+github-actions[bot]@users.noreply.github.com'
];

/**
 * Commits what an import wrote, when it changed anything, and pushes it.
 *
 * `[skip ci]` keeps the deploy workflow from deploying the org back into
 * itself; GitHub honours it on a push.
 *
 * @param {{ sourceDirs: string[], ref: string, token: string, total: number, instanceUrl: string }} options The package
 *        directories, the branch as `refs/heads/…`, the job's token, and what the commit says was read and from where
 * @return {Promise<boolean>} False when the repository already held all of it
 * @throws {Error} When the branch did not take it
 */
export async function commitImport({sourceDirs, ref, token, total, instanceUrl}) {
  await run('git', ['add', '-A', '--', ...sourceDirs]);
  if (!(await run('git', ['diff', '--cached', '--name-only'], {capture: true, echo: false})).trim()) {
    return false;
  }
  await run('git', [
    ...AUTHOR, 'commit', '--quiet',
    '-m', 'Import the org\'s existing customizations [skip ci]',
    '-m', `${total} components read from ${instanceUrl} by Malyavi AI Automation.`
  ]);
  try {
    await run('git', ['push', 'origin', `HEAD:${ref}`], {env: credentialFor(token)});
  } catch (thrown) {
    if (/\((?:fetch first|non-fast-forward)\)/.test(thrown.output ?? '')) {
      thrown.message = 'The branch was changed while the import ran, so nothing was committed. Run the import again.';
    }
    throw thrown;
  }
  return true;
}

/**
 * Git's configuration for one command that talks to GitHub: the checkout keeps
 * no credential, and every other command goes without.
 *
 * @param {string} token The job's token
 * @return {Record<string, string>} The variables
 */
export function credentialFor(token) {
  const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
  mask(basic);
  return {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `http.${process.env.GITHUB_SERVER_URL || 'https://github.com'}/.extraheader`,
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`
  };
}
