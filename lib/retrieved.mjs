import {readFile, realpath, writeFile} from 'node:fs/promises';
import {createRequire}                 from 'node:module';
import {delimiter, join, resolve}      from 'node:path';
import {fileURLToPath}                 from 'node:url';
import {run}                           from './exec.mjs';

/**
 * Turning what the org answered into source files, where the repository keeps
 * them.
 *
 * `sf project retrieve` does this with a library the CLI carries, after its own
 * calls to the org: a component the repository holds is written where it is,
 * whatever folder that is, a new one goes to `main/default`, and `.forceignore`
 * is honoured. `sf project convert mdapi` does none of the three, and a second
 * import with it would add a copy of everything the repository had moved. So
 * the library is called here, with the zip this action retrieved itself.
 *
 * **It runs in a process of its own**, started like any other command, so what
 * reads the repository's project file does not hold the job's tokens.
 */

/** The library, as the CLI depends on it. */
const LIBRARY = '@salesforce/source-deploy-retrieve';

/**
 * Writes retrieved components into the repository.
 *
 * @param {Array<{ zip: string, manifest: string }>} reads Each retrieve's zip and the manifest of what it asked for, as absolute paths
 * @param {{ sourceDirs: string[], scratch: string }} options The package directories, the first of which takes what is new, and where to keep a file
 * @return {Promise<Array<string|null>>} For each retrieve, why its components could not be written, or null
 */
export async function writeRetrieved(reads, {sourceDirs, scratch}) {
  const request = join(scratch, 'convert.json');
  const answer = join(scratch, 'converted.json');
  await writeFile(request, JSON.stringify({reads, sourceDirs: sourceDirs.map((dir) => resolve(dir))}));
  await run(process.execPath, [fileURLToPath(import.meta.url), request, answer], {echo: false});
  return JSON.parse(await readFile(answer, 'utf8'));
}

/**
 * The library out of the CLI on the path.
 *
 * @return {Promise<object>} The library
 * @throws {Error} When there is no CLI
 */
async function libraryOfTheCli() {
  for (const dir of (process.env.PATH ?? '').split(delimiter).filter(Boolean)) {
    const cli = await realpath(join(dir, 'sf')).catch(() => null);
    if (cli) {
      return createRequire(cli)(LIBRARY);
    }
  }
  throw new Error('The Salesforce CLI is not installed.');
}

/**
 * The process: writes one retrieve after another, since each is merged with
 * what the ones before it left.
 *
 * @param {string} request The file that says what to write
 * @param {string} answer The file to answer in
 * @return {Promise<void>}
 */
async function convert(request, answer) {
  const {reads, sourceDirs} = JSON.parse(await readFile(request, 'utf8'));
  const {ComponentSetBuilder, MetadataApiRetrieve} = await libraryOfTheCli();
  const failures = [];
  for (const {zip, manifest} of reads) {
    try {
      const components = await ComponentSetBuilder.build({
        manifest: {manifestPath: manifest, directoryPaths: sourceDirs},
        projectDir: process.cwd()
      });
      // What the CLI does with a finished retrieve. No org is asked for
      // anything, so the user it is given is never looked up.
      await new MetadataApiRetrieve({
        usernameOrConnection: 'none',
        components,
        merge: true,
        output: sourceDirs[0],
        registry: components.registry,
        suppressEvents: true
      }).post({
        id: '',
        done: true,
        success: true,
        status: 'Succeeded',
        fileProperties: [],
        zipFile: await readFile(zip, 'base64')
      });
      failures.push(null);
    } catch (thrown) {
      failures.push(String(thrown?.message ?? thrown).split('\n')[0]);
    }
  }
  await writeFile(answer, JSON.stringify(failures));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await convert(process.argv[2], process.argv[3]);
}
