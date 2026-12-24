import {execFileSync}                                                    from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir}                                                          from 'node:os';
import {dirname, join}                                                   from 'node:path';
import assert                                                            from 'node:assert/strict';
import {renderPackageXml}                                                from '../lib/manifest.mjs';
import {zipPackage}                                                      from '../lib/metadata-api.mjs';
import {writeRetrieved}                                                  from '../lib/retrieved.mjs';

/**
 * Writes made-up retrieves into a project with the library of the Salesforce
 * CLI on the path, with no org. Not one of `npm test`'s: it needs the real CLI,
 * at the version the published workflow pins, which is what it is there to
 * check. The library is the CLI's own and may change under a new version.
 */

const root = mkdtempSync(join(tmpdir(), 'convert-smoke-'));
const put = (path, text) => {
  mkdirSync(dirname(join(root, path)), {recursive: true});
  writeFileSync(join(root, path), text);
};
const xml = (type, body = '') =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<${type} xmlns="http://soap.sforce.com/2006/04/metadata">${body}</${type}>\n`;

const label = (name) => `<labels><fullName>${name}</fullName><language>en_US</language><value>${name}</value></labels>`;

/** One retrieve as `scripts/import.mjs` leaves it: the zip the org answers and the manifest it was asked with. */
async function read(name, types, files) {
  for (const [path, text] of Object.entries(files)) {
    put(`${name}/unpackaged/${path}`, text);
  }
  writeFileSync(join(root, `${name}.zip`), await zipPackage(join(root, name)));
  put(`${name}.xml`, renderPackageXml(types, '68.0'));
  return {zip: join(root, `${name}.zip`), manifest: join(root, `${name}.xml`)};
}

put('repo/sfdx-project.json', JSON.stringify({packageDirectories: [{path: 'force-app', default: true}], sourceApiVersion: '68.0'}));
put('repo/.forceignore', '**/Ignored.cls*\n');
put('repo/force-app/moved/classes/A.cls', 'old');
put('repo/force-app/moved/classes/A.cls-meta.xml', xml('ApexClass'));
put('repo/force-app/main/default/labels/CustomLabels.labels-meta.xml', xml('CustomLabels', label('Mine') + label('Shared')));
put('repo/force-app/main/default/lwc/panel/panel.js', 'old');
put('repo/force-app/main/default/lwc/panel/helper.js', 'only here');
put('repo/force-app/main/default/lwc/panel/panel.js-meta.xml', xml('LightningComponentBundle'));
put('repo/force-app/main/default/objects/Account/Account.object-meta.xml', xml('CustomObject', '<enableFeeds>true</enableFeeds>'));

const reads = [
  await read('classes', [{name: 'ApexClass', members: ['A', 'B', 'Ignored']}], Object.fromEntries(['A', 'B', 'Ignored'].flatMap((name) => [
    [`classes/${name}.cls`, `new ${name}`], [`classes/${name}.cls-meta.xml`, xml('ApexClass')]
  ]))),
  await read('fields', [{name: 'CustomField', members: ['Account.Tier__c']}], {
    'objects/Account.object': xml('CustomObject', '<fields><fullName>Tier__c</fullName><type>Text</type></fields>')
  }),
  await read('reports', [{name: 'Report', members: ['Sales', 'Sales/Won']}], {
    'reports/Sales-meta.xml': xml('ReportFolder', '<name>Sales</name>'), 'reports/Sales/Won.report': xml('Report', '<name>Won</name>')
  }),
  await read('bundles', [{name: 'LightningComponentBundle', members: ['panel']}], {
    'lwc/panel/panel.js': 'new', 'lwc/panel/panel.js-meta.xml': xml('LightningComponentBundle')
  }),
  await read('labels', [{name: 'CustomLabel', members: ['Shared', 'Theirs']}], {
    'labels/CustomLabels.labels': xml('CustomLabels', label('Shared') + label('Theirs'))
  }),
  {zip: join(root, 'missing.zip'), manifest: join(root, 'classes.xml')}
];

process.chdir(join(root, 'repo'));
const {failures, asInOrg} = await writeRetrieved(reads, {sourceDirs: ['force-app'], scratch: root});
const held = execFileSync('find', ['force-app', '-type', 'f'], {encoding: 'utf8'}).trim().split('\n').sort();

assert.deepEqual(failures.slice(0, 5), [null, null, null, null, null]);
assert.match(failures[5], /ENOENT/);
assert.deepEqual(held, [
  'force-app/main/default/classes/B.cls',
  'force-app/main/default/classes/B.cls-meta.xml',
  'force-app/main/default/labels/CustomLabels.labels-meta.xml',
  'force-app/main/default/lwc/panel/panel.js',
  'force-app/main/default/lwc/panel/panel.js-meta.xml',
  'force-app/main/default/objects/Account/Account.object-meta.xml',
  'force-app/main/default/objects/Account/fields/Tier__c.field-meta.xml',
  'force-app/main/default/reports/Sales.reportFolder-meta.xml',
  'force-app/main/default/reports/Sales/Won.report-meta.xml',
  'force-app/moved/classes/A.cls',
  'force-app/moved/classes/A.cls-meta.xml'
]);
assert.equal(readFileSync('force-app/moved/classes/A.cls', 'utf8'), 'new A');
assert.equal(existsSync('force-app/main/default/classes/A.cls'), false);
// A read of the fields alone leaves what the object's own file says.
assert.match(readFileSync('force-app/main/default/objects/Account/Account.object-meta.xml', 'utf8'), /enableFeeds/);
// Replaced whole. If a CLI starts adding to it instead, a label only the
// repository has would pass for the org's.
const labels = readFileSync('force-app/main/default/labels/CustomLabels.labels-meta.xml', 'utf8');
assert.deepEqual([...labels.matchAll(/<fullName>(.*?)<\/fullName>/g)].map(([, name]) => name).sort(), ['Shared', 'Theirs']);
// As the org has them: every file but the one the library left alone, and the one
// it removed from a bundle, since the org's bundle is without it.
assert.deepEqual(asInOrg.filter((path) => !held.includes(path)), ['force-app/main/default/lwc/panel/helper.js']);
assert.deepEqual(held.filter((path) => !asInOrg.includes(path)), [
  'force-app/main/default/objects/Account/Account.object-meta.xml'
]);
console.log('The CLI\'s library writes retrieved components where the repository keeps them.');
