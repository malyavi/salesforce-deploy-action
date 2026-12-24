import {readdir, readFile, realpath, stat, utimes, writeFile} from 'node:fs/promises';
import {createRequire}                                        from 'node:module';
import {delimiter, join, relative, resolve, sep}              from 'node:path';
import {fileURLToPath}                                        from 'node:url';
import {run}                                                  from './exec.mjs';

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

/** The time given to every file before the library writes, so that one it wrote can be told by having another. */
const UNTOUCHED = new Date(0);

/**
 * Writes retrieved components into the repository.
 *
 * @param {Array<{ zip: string, manifest: string }>} reads Each retrieve's zip and the manifest of what it asked for, as absolute paths
 * @param {{ sourceDirs: string[], scratch: string }} options The package directories, the first of which takes what is new, and where to keep a file
 * @return {Promise<{ failures: Array<string|null>, asInOrg: string[] }>} For each retrieve, why its components could not be
 *         written, or null; and the files that are now exactly as the org has them, from the working directory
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
  const before = await filesIn(sourceDirs);
  await forget(before);
  for (const {zip, manifest} of reads) {
    // The clock of the files themselves, which is coarser than the process's.
    let since = 0;
    try {
      const components = await ComponentSetBuilder.build({
        manifest: {manifestPath: manifest, directoryPaths: sourceDirs},
        projectDir: process.cwd()
      });
      await writeFile(`${answer}.clock`, '');
      since = (await stat(`${answer}.clock`)).mtimeMs;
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
      // It may have stopped in the middle of a file.
      await forget((await filesIn(sourceDirs)).filter(({mtime}) => since > 0 && mtime >= since));
    }
  }
  await writeFile(answer, JSON.stringify({failures, asInOrg: await asInOrg(before, sourceDirs)}));
}

/**
 * Every file under the package directories, and when it was last written.
 *
 * @param {string[]} sourceDirs The directories, as absolute paths
 * @return {Promise<Array<{ path: string, mtime: number }>>} The files
 */
async function filesIn(sourceDirs) {
  const files = [];
  for (const dir of sourceDirs) {
    for (const entry of await readdir(dir, {recursive: true, withFileTypes: true})) {
      if (entry.isFile()) {
        const path = join(entry.parentPath, entry.name);
        files.push({path, mtime: (await stat(path)).mtimeMs});
      }
    }
  }
  return files;
}

/**
 * Marks files as not written by the library.
 *
 * @param {Array<{ path: string }>} files The files
 * @return {Promise<void>}
 */
async function forget(files) {
  for (const {path} of files) {
    await utimes(path, UNTOUCHED, UNTOUCHED);
  }
}

/**
 * The files that are exactly as the org has them: those the library wrote, and
 * those of a bundle it removed because the org's has no such file.
 *
 * Told by the files and not by the library's own report, which names every file
 * of a bundle it wrote any part of. What it writes is what the org answered: it
 * replaces a file whole, and leaves nothing of the repository's own in it.
 *
 * @param {Array<{ path: string }>} before The files there were before the library wrote
 * @param {string[]} sourceDirs The package directories, as absolute paths
 * @return {Promise<string[]>} Paths from the working directory, as git writes them
 */
async function asInOrg(before, sourceDirs) {
  const after = await filesIn(sourceDirs);
  const kept = new Set(after.map(({path}) => path));
  const paths = before.map(({path}) => path).filter((path) => !kept.has(path));
  for (const {path, mtime} of after) {
    if (mtime !== UNTOUCHED.getTime()) {
      paths.push(path);
    }
  }
  return paths.map((path) => relative(process.cwd(), path).split(sep).join('/'));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await convert(process.argv[2], process.argv[3]);
}
