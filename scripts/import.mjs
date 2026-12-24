import {mkdir, mkdtemp, writeFile}                              from 'node:fs/promises';
import {tmpdir}                                                 from 'node:os';
import {join, resolve}                                          from 'node:path';
import {resolveMalyavi}                                         from '../lib/config.mjs';
import {requireContained}                                       from '../lib/contained.mjs';
import {error, group, printVerbatim, summary}                   from '../lib/core.mjs';
import {withholdFromCommands}                                   from '../lib/exec.mjs';
import {anchorImport, readAnchor}                               from '../lib/import-anchor.mjs';
import {commitImport}                                           from '../lib/import-commit.mjs';
import {folderTypeOf, ownNames, plannedReads}                   from '../lib/import-scope.mjs';
import {ConfigError, failureMessage, input, listInput}          from '../lib/inputs.mjs';
import {errorTitle, JOB_SECRETS, malyaviClient, MalyaviRefusal} from '../lib/malyavi.mjs';
import {renderPackageXml}                                       from '../lib/manifest.mjs';
import {escaped, metadataSoap}                                  from '../lib/metadata-soap.mjs';
import {writeRetrieved}                                         from '../lib/retrieved.mjs';
import {installToolchain}                                       from '../lib/toolchain.mjs';

/**
 * Copies an org's own customizations into the repository, and commits what
 * changed. The tag deployments start from then moves to that commit, so that
 * none of them sends the org what was read from it; see `lib/import-anchor.mjs`.
 *
 * Reads the types the org has, lists each one's components, retrieves the
 * org's own and writes them as source. A type or a folder that cannot be read
 * is reported and the rest go on; a request Malyavi declines ends the run,
 * since the next would be declined too.
 *
 * Every request to the org is a read; see `lib/metadata-soap.mjs` for why that
 * is this action's to keep.
 */

/**
 * What the org says it left out of one retrieve, printed at most. It lists
 * hundreds of its own list views that it then cannot find.
 */
const MAX_PROBLEMS = 5;

/**
 * Asks made of Malyavi for one request, about five minutes of them. Files are
 * written at the end, so giving up sooner would lose all a long run has read.
 */
const MAX_ASKS = 10;

/**
 * Resolves the inputs.
 *
 * @return {object} The configuration
 * @throws {ConfigError} When one is missing or malformed
 */
function resolveConfig() {
  const malyavi = resolveMalyavi();
  if (!malyavi) {
    throw new ConfigError(
      'The `malyavi-org-id` input is required: an import reads the org through Malyavi.',
      {refusal: 'malyavi_org_id_invalid'}
    );
  }
  const apiVersion = input('api-version', '68.0');
  if (!/^\d{2,3}\.0$/.test(apiVersion)) {
    throw new ConfigError(`The \`api-version\` input must be a version such as 68.0, not "${apiVersion}".`);
  }
  const ref = process.env.GITHUB_REF ?? '';
  if (!ref.startsWith('refs/heads/')) {
    throw new ConfigError('An import commits to the branch it runs on, so run it on a branch.');
  }
  return {
    malyavi,
    apiVersion,
    ref,
    sourceDirs: listInput('source-dirs', ['force-app']),
    cliVersion: input('sf-cli-version', 'latest'),
    token: process.env.GITHUB_TOKEN ?? ''
  };
}

/**
 * Runs the import.
 *
 * @return {Promise<void>}
 */
async function main() {
  const config = resolveConfig();
  const client = malyaviClient({...config.malyavi, maxAsks: MAX_ASKS});
  client.requireIdentity();
  withholdFromCommands(JOB_SECRETS);

  // Installed from an empty directory, where the repository's `.npmrc` does not apply.
  await group('Install the Salesforce CLI', async () => installToolchain({
    ...config, needsDelta: false, installDir: await scratchDir()
  }));
  await prepareProject(config);

  const deployed = await readAnchor(config);
  console.log(`Reading org ${config.malyavi.orgId} through Malyavi at ${config.malyavi.url}.`);
  const org = metadataSoap(client, config);
  const scratch = await scratchDir();
  const rows = [];
  const reads = [];
  for (const types of plannedReads(await typesOf(org))) {
    const read = await readTypes(types, {org, config, scratch, rows});
    if (read) {
      reads.push(read);
    }
  }

  const {failures, asInOrg} = reads.length > 0
    ? await writeRetrieved(reads, {...config, scratch})
    : {failures: [], asInOrg: []};
  failures.forEach((why, index) => {
    if (why) {
      refuse(reads[index].rows, 'not written', why);
    }
  });

  const total = rows.reduce((sum, {why, count}) => sum + (why ? 0 : count), 0);
  await summary(render(rows, total));
  // Every type refused is a run that read nothing, not one with nothing to
  // read: it stops here with the first reason.
  const refused = rows.filter(({why}) => why);
  if (refused.length > 0 && refused.length === rows.length) {
    throw new ConfigError(
      `Nothing could be read from the org; ${refused.length} reads were refused. First: ${refused[0].type}: ${refused[0].why}`
    );
  }

  // A deployment that ended meanwhile changed the org after some of it was
  // read, and committing that would put the old version back over the new.
  if (await readAnchor(config) !== deployed) {
    throw new ConfigError(
      'A deployment from this branch finished while the import ran, so some of what was read may be out of date ' +
      'and nothing was committed. Run the import again.'
    );
  }
  const isCommitted = await commitImport({...config, total, instanceUrl: org.instanceUrl()});
  console.log(isCommitted
    ? `Committed ${total} components.`
    : 'Nothing to commit: the repository already holds what the org has.');
  await summary(`\n### What the next deployment starts from\n\n${await anchorImport({...config, deployed, asInOrg, isCommitted})}`);
}

/**
 * Makes sure there is a Salesforce DX project to write into, without touching
 * one that is there: Malyavi commits a project file when it sets a repository
 * up, and git keeps no empty source directory.
 *
 * @param {object} config The configuration
 * @return {Promise<void>}
 * @throws {ConfigError} When a path leads outside the repository
 */
async function prepareProject(config) {
  const project = {
    packageDirectories: config.sourceDirs.map((path, index) => ({path, default: index === 0})),
    sfdcLoginUrl: 'https://login.salesforce.com',
    sourceApiVersion: config.apiVersion
  };
  try {
    await writeFile('sfdx-project.json', `${JSON.stringify(project, null, 2)}\n`, {flag: 'wx'});
    console.log('Wrote a minimal sfdx-project.json; commit one to the repository to keep it.');
  } catch (thrown) {
    if (thrown.code !== 'EEXIST') {
      throw thrown;
    }
  }
  await requireContained(config);
  for (const dir of config.sourceDirs) {
    await mkdir(dir, {recursive: true});
  }
}

/**
 * The types the org has, without which there is nothing to go on with.
 *
 * @param {object} org The org
 * @return {Promise<object[]>} The types
 * @throws {ConfigError} When the org did not say
 */
async function typesOf(org) {
  let why = 'it named none';
  try {
    const types = await org.describe();
    if (types.length > 0) {
      return types;
    }
  } catch (thrown) {
    why = reasonOf(thrown);
  }
  throw new ConfigError(`Salesforce did not say which metadata types the org has: ${why}`);
}

/**
 * Lists and retrieves the types of one retrieve, and puts a row for each on the
 * report.
 *
 * **All of them or none.** They are read together because they share a file, so
 * without one of them the file would come back incomplete and replace a whole
 * one in the repository.
 *
 * @param {Array<{ name: string, inFolder: boolean }>} types The types
 * @param {{ org: object, config: object, scratch: string, rows: object[] }} run The org, the configuration, where to keep files, and the report
 * @return {Promise<{ zip: string, manifest: string, rows: object[] }|null>} What was retrieved, or null when there was nothing or it failed
 * @throws {MalyaviRefusal} When Malyavi declined
 */
async function readTypes(types, {org, config, scratch, rows}) {
  const wanted = [];
  for (const type of types) {
    try {
      const {members, missed} = await membersOf(type, org);
      for (const {folder, why} of missed) {
        const row = {type: `${type.name} in ${folder}`, count: 0};
        rows.push(row);
        refuse([row], 'not listed', why);
      }
      if (members.length > 0) {
        wanted.push({name: type.name, members});
      }
    } catch (thrown) {
      const why = reasonOf(thrown);
      const row = {type: type.name, count: 0};
      const others = types.filter((other) => other !== type).map(({name}) => ({type: name, count: 0}));
      rows.push(row, ...others);
      refuse([row], 'not listed', why);
      if (others.length > 0) {
        refuse(others, 'not read', `kept in one file with ${type.name}, which could not be listed`);
      }
      return null;
    }
  }
  if (wanted.length === 0) {
    return null;
  }

  const read = wanted.map(({name, members}) => ({type: name, count: members.length}));
  rows.push(...read);
  try {
    const {zip, problems} = await org.retrieve(wanted);
    const path = join(scratch, `${wanted[0].name}.zip`);
    const manifest = join(scratch, `${wanted[0].name}.xml`);
    await writeFile(path, zip);
    await writeFile(manifest, renderPackageXml(
      wanted.map(({name, members}) => ({name, members: members.map(escaped)})), config.apiVersion
    ));
    printVerbatim([
      ...read.map(({type, count}) => `${type}: ${count}`),
      ...problems.slice(0, MAX_PROBLEMS).map((problem) => `  ${problem}`),
      ...(problems.length > MAX_PROBLEMS ? [`  and ${problems.length - MAX_PROBLEMS} more like these`] : [])
    ].join('\n'));
    return {zip: path, manifest, rows: read};
  } catch (thrown) {
    refuse(read, 'not read', reasonOf(thrown));
    return null;
  }
}

/**
 * The org's own components of a type, its folders among them. A folder that
 * cannot be listed is left out alone: what the others hold is in files of its
 * own.
 *
 * @param {{ name: string, inFolder: boolean }} type The type
 * @param {object} org The org
 * @return {Promise<{ members: string[], missed: Array<{ folder: string, why: string }> }>} Their names, in order, and the folders left out
 * @throws {Error} When the type cannot be listed
 */
async function membersOf({name, inFolder}, org) {
  if (!inFolder) {
    return {members: sorted(ownNames(name, await org.list(name))), missed: []};
  }
  const folders = ownNames(name, await org.list(folderTypeOf(name)));
  const names = [];
  const missed = [];
  for (const folder of folders) {
    try {
      names.push(folder, ...ownNames(name, await org.list(name, folder)));
    } catch (thrown) {
      missed.push({folder, why: reasonOf(thrown)});
    }
  }
  return {members: sorted(names), missed};
}

const sorted = (names) => [...new Set(names)].sort();

/**
 * Records why types are missing from the import.
 *
 * @param {object[]} rows Their rows of the report
 * @param {string} what How far they got
 * @param {string} why The reason
 * @return {void}
 */
function refuse(rows, what, why) {
  for (const row of rows) {
    row.why = why;
    row.what = what;
  }
  printVerbatim(`${rows.map(({type}) => type).join(', ')}: ${what}: ${why}`);
}

/**
 * Why a type could not be read.
 *
 * @param {Error} thrown The failure
 * @return {string} The reason
 * @throws {MalyaviRefusal} When it was Malyavi's, which is about the run and not the type
 */
function reasonOf(thrown) {
  if (thrown instanceof MalyaviRefusal) {
    throw thrown;
  }
  return thrown.message;
}

/**
 * The report shown under the run.
 *
 * @param {object[]} rows A row for each type
 * @param {number} total The components imported
 * @return {string} Markdown
 */
function render(rows, total) {
  const cell = (text) => text.replace(/\|/g, '/').replace(/</g, '&lt;');
  return [
    `## Imported ${total} components`,
    '',
    '| Type | Components |',
    '|---|---|',
    ...rows.map(({type, count, what, why}) => `| ${cell(type)} | ${why ? `${what}: ${cell(why)}` : count} |`),
    '',
    'Custom metadata records are left out, since they often hold keys. Labels and Apex are not, and can hold one too: ' +
    'look through them before sharing this repository.'
  ].join('\n');
}

/**
 * A new directory of the runner's own, outside the repository.
 *
 * @return {Promise<string>} Its path
 */
function scratchDir() {
  return mkdtemp(join(resolve(process.env.RUNNER_TEMP || tmpdir()), 'malyavi-import-'));
}

try {
  await main();
} catch (thrown) {
  error(failureMessage(thrown), {title: errorTitle(thrown)});
  if (thrown instanceof MalyaviRefusal) {
    await summary(`## The import was refused\n\n${thrown.message}`);
  }
  process.exitCode = 1;
}
