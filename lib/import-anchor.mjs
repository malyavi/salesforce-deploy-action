import {anchorTag, DEFAULT_TAG_PREFIX, recordDeployed} from './anchor.mjs';
import {warn}                                          from './core.mjs';
import {run}                                           from './exec.mjs';
import {credentialFor}                                 from './import-commit.mjs';

/**
 * Recording that the org already has what an import committed.
 *
 * The commit is never deployed, so without this the next deployment, which
 * starts from the anchor, would send the org its own metadata back. Moving the
 * anchor claims that the org has everything up to the commit, so it moves only
 * when that is known: see `lib/anchor.mjs` for what a change left out of a
 * delta costs.
 *
 * **What the org has is what the import just read from it**, and nothing else
 * is asked. Who made a commit would say less: a branch can carry another org's
 * import, and a change made by hand can be live already.
 */

/** Git's name for a tree with nothing in it, which every repository knows. */
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

/** Files named in one list, at most. */
const MAX_NAMED = 5;

/**
 * The commit the anchor records, read from the remote as it is now.
 *
 * Read with git and not the API helpers, which answer null both for a tag that
 * is not there and for one that could not be read. Taken for the first, the
 * second would hide a change that is waiting.
 *
 * @param {{ ref: string, token: string }} config The branch as `refs/heads/…` and the job's token
 * @return {Promise<string|null>} The commit, or null when there is no such tag
 * @throws {Error} When the remote did not answer
 */
export async function readAnchor({ref, token}) {
  const name = `refs/tags/${tagOf(ref)}`;
  const listed = await run('git', ['ls-remote', 'origin', name], {capture: true, echo: false, env: credentialFor(token)});
  return listed.split('\n').map((line) => line.split('\t')).find(([, one]) => one === name)?.[0] ?? null;
}

/**
 * Moves the anchor to the commit an import ended at, unless that would hide a
 * change the org may not have.
 *
 * Bookkeeping only, as `recordDeployed` is: the import has succeeded, so what
 * goes wrong here is warned about and leaves the anchor alone.
 *
 * @param {{ ref: string, token: string, sourceDirs: string[], deployed: string|null, asInOrg: string[], isCommitted: boolean }} options
 *        The branch as `refs/heads/…`, the job's token, the package directories, what `readAnchor` answered, the files
 *        that are now exactly as the org has them, and whether the import had anything to commit
 * @return {Promise<string>} Where the anchor points now or why it was not moved, as Markdown
 */
export async function anchorImport(options) {
  const tag = tagOf(options.ref);
  let decision;
  try {
    decision = await decide(tag, options);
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
 * The anchor's name: the branch is what the published workflows call the
 * environment.
 *
 * @param {string} ref The branch as `refs/heads/…`
 * @return {string} Tag name, without the `refs/tags/` prefix
 */
function tagOf(ref) {
  return anchorTag({tagPrefix: DEFAULT_TAG_PREFIX, environment: ref.slice('refs/heads/'.length), anchorTag: ''});
}

/**
 * Decides whether the anchor may move.
 *
 * @param {string} tag The anchor's name
 * @param {object} options What `anchorImport` was given
 * @return {Promise<{ imported: string, left?: string, note?: string }>} The commit to move it to, with why it stays or what to say of the move
 * @throws {Error} When the history could not be read
 */
async function decide(tag, {token, sourceDirs, deployed, asInOrg, isCommitted}) {
  // Without its history a branch looks unrelated to its own anchor, and a
  // change waiting between the two could not be seen.
  if ((await git('rev-parse', '--is-shallow-repository')).trim() !== 'false') {
    throw new Error('the checkout does not have the branch\'s history (`fetch-depth: 0`).');
  }
  const imported = (await git('rev-parse', 'HEAD')).trim();
  if (deployed === imported) {
    return {imported, left: `\`${tag}\` already points at ${short(imported)}, so there was nothing to move.`};
  }
  if (deployed) {
    // It may be a commit pushed after this branch was checked out.
    await run('git', ['fetch', '--quiet', '--no-tags', 'origin', `refs/tags/${tag}`], {
      capture: true, echo: false, env: credentialFor(token)
    });
  }
  if (deployed && await isAncestor(imported, deployed)) {
    return {
      imported,
      left: `\`${tag}\` was not moved: it points at ${short(deployed)}, which is newer than this import.`
    };
  }

  // A deployment ignores an anchor its commit does not descend from, so one
  // that is not in this history hides nothing more than none at all.
  const base = deployed && await isAncestor(deployed, imported) ? deployed : null;
  const known = new Set(asInOrg);
  const unread = (await differing(base, imported, sourceDirs)).filter((path) => !known.has(path) && !isHidden(path));
  if (!base) {
    return {imported, note: describeFirst(deployed, unread)};
  }
  const replaced = isCommitted ? await replacedSince(base, imported, sourceDirs) : '';
  return unread.length > 0
    ? {imported, left: describeWaiting(tag, base, unread) + replaced}
    : {imported, note: replaced};
}

/**
 * The files of the package directories that differ between two commits.
 *
 * @param {string|null} from The commit to compare with, or null for every file there is
 * @param {string} to The commit to compare
 * @param {string[]} sourceDirs The package directories
 * @return {Promise<string[]>} The files, in order; a file that moved is both of its names
 */
async function differing(from, to, sourceDirs) {
  const listing = await git('diff', '--name-only', '--no-renames', '-z', from ?? EMPTY_TREE, to, '--', ...sourceDirs);
  return listing.split('\0').filter(Boolean);
}

/**
 * Names the files that had changed on the branch and that the import set to
 * what the org has. A change that never reached the org is undone that way, and
 * no deployment will bring it back.
 *
 * @param {string} base The commit the anchor points at
 * @param {string} imported The import's commit
 * @param {string[]} sourceDirs The package directories
 * @return {Promise<string>} Markdown, or an empty string when there are none
 */
async function replacedSince(base, imported, sourceDirs) {
  const changed = new Set(await differing(base, `${imported}^`, sourceDirs));
  const replaced = (await differing(`${imported}^`, imported, sourceDirs)).filter((path) => changed.has(path));
  return replaced.length === 0 ? '' : '\n\n' + [
    `These files had changed on the branch since ${short(base)}, and the import set them to what the org has. If one ` +
    'of them held a change that was not deployed, make that change again:',
    '',
    ...named(replaced)
  ].join('\n');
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
 * Says why the anchor stays.
 *
 * @param {string} tag The anchor's name
 * @param {string} deployed The commit it points at
 * @param {string[]} unread The files the org may not have
 * @return {string} Markdown
 */
function describeWaiting(tag, deployed, unread) {
  return [
    `\`${tag}\` was not moved from ${short(deployed)}: these files changed since then and are not what this import ` +
    'read from the org, so they may be waiting to be deployed, and moving it would leave them out. The next ' +
    'deployment carries them, and what was imported with them:',
    '',
    ...named(unread)
  ].join('\n');
}

/**
 * What to say of an anchor that is the first, or that replaces one a deployment
 * would have ignored.
 *
 * @param {string|null} deployed The commit it pointed at, if there was one
 * @param {string[]} unread The files the org may not have, which now count as deployed
 * @return {string} Markdown
 */
function describeFirst(deployed, unread) {
  const reason = deployed ? ` It pointed at ${short(deployed)}, which is not in this branch's history.` : '';
  return unread.length === 0 ? reason : [
    `${reason}\n\nNothing recorded before this what the org has. These files are in the repository and are not what ` +
    'this import read from the org, which may not have them. They now count as deployed, so no deployment sends them ' +
    'until they change again. Deploy the ones the org should have yourself:',
    '',
    ...named(unread)
  ].join('\n');
}

/**
 * The first few of a list of files, and how many more there are.
 *
 * @param {string[]} paths The files
 * @return {string[]} Lines of a Markdown list
 */
function named(paths) {
  const more = paths.length - MAX_NAMED;
  return [
    ...paths.slice(0, MAX_NAMED).map((path) => `- \`${path.replaceAll('`', '\'')}\``),
    ...(more > 0 ? [`- and ${more} more`] : [])
  ];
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
function git(...args) {
  return run('git', args, {capture: true, echo: false});
}

const short = (sha) => `\`${sha.slice(0, 7)}\``;
