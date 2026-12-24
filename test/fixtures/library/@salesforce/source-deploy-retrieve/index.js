// The CLI's library with no CLI behind it. A "zip" is JSON, `{path: text}`: a
// file the project holds is written where it is, a new one to main/default, and
// what a bundle has and the org's has not is removed. A text of `half` is
// written, and fails.
// The real library is held to the same in test/convert-smoke.mjs.

const fs = require('node:fs');
const path = require('node:path');

const secrets = ['ACTIONS_ID_TOKEN_REQUEST_TOKEN', 'ACTIONS_ID_TOKEN_REQUEST_URL', 'GITHUB_TOKEN'];

exports.ComponentSetBuilder = {
  build: async ({manifest, projectDir}) => ({...manifest, projectDir, registry: {}})
};

exports.MetadataApiRetrieve = class {
  constructor(options) {
    this.options = options;
  }

  async post({zipFile}) {
    const {components, output} = this.options;
    fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({
      converts: fs.readFileSync(components.manifestPath, 'utf8'),
      holds: secrets.filter((name) => process.env[name])
    }) + '\n');
    const files = JSON.parse(Buffer.from(zipFile, 'base64').toString());
    const held = components.directoryPaths.flatMap((dir) =>
      fs.readdirSync(dir, {recursive: true}).map((file) => path.join(dir, file)));
    for (const [file, text] of Object.entries(files)) {
      if (text === 'unwritable') {
        throw new Error(`Component conversion failed: ${file}\nand more`);
      }
      const target = held.find((one) => one.endsWith(path.sep + file)) ?? path.join(output, 'main/default', file);
      fs.mkdirSync(path.dirname(target), {recursive: true});
      if (file.startsWith('lwc/')) {
        fs.readdirSync(path.dirname(target)).filter((one) => !(path.posix.join(path.posix.dirname(file), one) in files))
          .forEach((one) => fs.rmSync(path.join(path.dirname(target), one)));
      }
      fs.writeFileSync(target, text);
      if (text === 'half') {
        throw new Error(`Component conversion failed: ${file}`);
      }
    }
  }
};
