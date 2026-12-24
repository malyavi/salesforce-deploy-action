import {anchorTag, DEFAULT_TAG_PREFIX, recordDeployed} from './anchor.mjs';
import {warn}                                          from './core.mjs';
import {run}                                           from './exec.mjs';
import {credentialFor, isImportCommit}                 from './import-commit.mjs';

/**
 * Recording that the org already has what an import committed.
 *
 * The commit is never deployed, so without this the next deployment, which
 * starts from the anchor, would send the org its own metadata back. Moving the
 * anchor claims that everything up to the commit is live, so it stays where it
 * is while a change is waiting to be deployed: see `lib/anchor.mjs` for what a
 * change left out of a delta costs.
 */

/** Git's name for a tree with nothing in it, which every repository knows. */
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

/** Files named when a change is waiting, at most. */
const MAX_NAMED = 5;

/**
 * Moves the anchor to the commit an import ended at, unless that would hide a
 * change the org does not have.
 *
 * Bookkeeping only, as `recordDeployed` is: the import has succeeded, so what
 * goes wrong here is warned about and leaves the anchor alone.
 *
 * @param {{ ref: string, token: string, sourceDirs: string[], isCommitted: boolean }} options The branch as `refs/heads/…`,
 *        the job's token, the package directories, and whether the import had anything to commit
 * @return {Promise<string>} Where the anchor points now or why it was not moved, as Markdown
 */
export async function anchorImport({ref, token, sourceDirs, isCommitted}) {
  // The branch is what the published workflows call the environment.
  const tag = anchorTag({tagPrefix: DEFAULT_TAG_PREFIX, environment: ref.slice('refs/heads/'.length), anchorTag: ''});
  let decision;
  try {
    decision = await decide({tag, token, sourceDirs, isCommitted});
  } catch (thrown) {
    warn(`Could not tell what ${tag} records, so it was left where it is: ${thrown.message}`);
    return `\`${tag}\` was not moved: what it records could not be read. Run the import again to move it.`;
  }

  const {imported, left, note} = decision;
  if (left) {
    return left;
  }
  if (!(await recordDeployed(imported, {tag, checkOnly: false, moveAnchor: true}))) {
    return `\`${tag}\` could not be moved, so the next deployment may send the org what this import read from it. ` +
      'Run the import again to move it.';
  }
  return `\`${tag}\` now points at ${short(imported)}: the next deployment carries only what changes after it.${note}`;
}

/**
 * Decides whether the anchor may move.
 *
 * @param {{ tag: string, token: string, sourceDirs: string[], isCommitted: boolean }} options The anchor's name and what `anchorImport` was given
 * @return {Promise<{ imported: string, left?: string, note?: string }>} The commit to move it to, with why it stays or what to say of the move
 * @throws {Error} When the tag or the history could not be read
 */
async function decide({tag, token, sourceDirs, isCommitted}) {
  // Without its history a branch looks unrelated to its own anchor, and a
  // change waiting between the two could not be seen.
  if (await git('rev-parse', '--is-shallow-repository') !== 'false') {
    throw new Error('the checkout does not have the branch\'s history (`fetch-depth: 0`).');
  }
  const imported = await git('rev-parse', 'HEAD');
  const started = isCommitted ? await git('rev-parse', 'HEAD^') : imported;
  const deployed = await deployedCommit(tag, token);

  if (deployed === imported) {
    return {imported, left: `\`${tag}\` already points at ${short(imported)}, so there was nothing to move.`};
  }
  if (deployed && await isAncestor(imported, deployed)) {
    return {
      imported,
      left: `\`${tag}\` was not moved: it points at ${short(deployed)}, which is newer than this import.`
    };
  }
  if (deployed && await isAncestor(deployed, started)) {
    const waiting = await notImported(deployed, started, sourceDirs);
    return waiting.length > 0
      ? {imported, left: describeWaiting(tag, deployed, waiting)}
      : {imported, note: ''};
  }

  // A deployment ignores an anchor its commit does not descend from, so one
  // that is not in this history hides nothing more than none at all.
  const reason = deployed ? ` It pointed at ${short(deployed)}, which is not in this branch's history.` : '';
  const older = await notImported(null, started, sourceDirs);
  return {
    imported,
    note: reason + (older.length > 0
      ? '\n\nNothing recorded before this what the org has, so metadata the repository held before the import ' +
      'counts as deployed too. If the org does not have some of it, deploy that yourself.'
      : '')
  };
}

/**
 * The commit the anchor records, read from the remote as it is now: a
 * deployment may have moved it since the checkout.
 *
 * Read with git and not the API helpers, which answer null both for a tag that
 * is not there and for one that could not be read. Taken for the first, the
 * second would hide a change that is waiting.
 *
 * @param {string} tag The anchor's name
 * @param {string} token The job's token
 * @return {Promise<string|null>} The commit, or null when there is no such tag
 * @throws {Error} When the remote did not answer
 */
async function deployedCommit(tag, token) {
  const ref = `refs/tags/${tag}`;
  const env = credentialFor(token);
  const listed = await run('git', ['ls-remote', 'origin', ref], {capture: true, echo: false, env});
  const [sha] = listed.split('\n').map((line) => line.split('\t')).find(([, name]) => name === ref) ?? [];
  if (!sha) {
    return null;
  }
  await run('git', ['fetch', '--quiet', '--no-tags', 'origin', ref], {capture: true, echo: false, env});
  return git('rev-parse', `${sha}^{commit}`);
}

/**
 * The metadata that differs between two commits for any reason but an import
 * having copied it from the org.
 *
 * A file that was changed and put back differs in nothing a deployment would
 * send, so it does not count. One that both an import and somebody else changed
 * does: which of the two the org has is not known. So does one no commit
 * accounts for, as when a merge brought an old version back.
 *
 * @param {string|null} from The commit to start after, or null for all of the history
 * @param {string} to The commit to end at
 * @param {string[]} sourceDirs The package directories
 * @return {Promise<string[]>} The files, in order
 */
async function notImported(from, to, sourceDirs) {
  const differing = await git('diff', '--name-only', '--no-renames', from ?? EMPTY_TREE, to, '--', ...sourceDirs);
  // `-c` names what a merge itself changed, as when a conflict was settled.
  // `--full-history` keeps both sides of a merge that took only one of them.
  const log = await git(
    'log', '--full-history', '-c', '--no-renames', '--name-only', '--format=%x00%ae%x00%s',
    from ? `${from}..${to}` : to, '--', ...sourceDirs
  );

  const byImport = new Set();
  const byOthers = new Set();
  const [, ...fields] = log.split('\0');
  for (let at = 0; at < fields.length; at += 2) {
    const [subject, ...paths] = fields[at + 1].split('\n');
    const changed = isImportCommit({email: fields[at], subject}) ? byImport : byOthers;
    paths.forEach((path) => changed.add(path));
  }
  return differing.split('\n').filter((path) => (
    path && !isHidden(path) && (byOthers.has(path) || !byImport.has(path))
  ));
}

/**
 * Whether a file is one git or an editor keeps, such as the `.gitkeep` of an
 * empty source directory, which no deployment carries.
 *
 * @param {string} path The file
 * @return {boolean} True for a name that starts with a dot
 */
function isHidden(path) {
  return path.slice(path.lastIndexOf('/') + 1).startsWith('.');
}

/**
 * Says why the anchor stays, naming the first files that are waiting.
 *
 * @param {string} tag The anchor's name
 * @param {string} deployed The commit it points at
 * @param {string[]} waiting The files
 * @return {string} Markdown
 */
function describeWaiting(tag, deployed, waiting) {
  const more = waiting.length - MAX_NAMED;
  return [
    `\`${tag}\` was not moved from ${short(deployed)}: the branch has changes since then that are waiting to be ` +
    'deployed, and moving it would leave them out. The next deployment carries them, and what was imported with them.',
    '',
    ...waiting.slice(0, MAX_NAMED).map((path) => `- \`${path.replaceAll('`', '\'')}\``),
    ...(more > 0 ? [`- and ${more} more`] : [])
  ].join('\n');
}

/**
 * Whether one commit is in the history of another.
 *
 * @param {string} older The commit to look for
 * @param {string} newer The commit whose history it is
 * @return {Promise<boolean>} True when it is, or when they are the same
 * @throws {Error} When git could not tell
 */
async function isAncestor(older, newer) {
  try {
    await git('merge-base', '--is-ancestor', older, newer);
    return true;
  } catch (thrown) {
    if (thrown.exitCode === 1) {
      return false;
    }
    throw thrown;
  }
}

/**
 * Asks git something about the repository.
 *
 * @param {...string} args The command
 * @return {Promise<string>} What it answered
 */
async function git(...args) {
  return (await run('git', ['-c', 'core.quotePath=false', ...args], {capture: true, echo: false})).trim();
}

const short = (sha) => `\`${sha.slice(0, 7)}\``;
