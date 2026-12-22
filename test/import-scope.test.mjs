import {describe, it}                      from 'node:test';
import assert                              from 'node:assert/strict';
import {isSkipped, ownNames, plannedReads} from '../lib/import-scope.mjs';

/** What an import takes from an org, and which types it reads together. */

const type = (name, children = [], inFolder = false) => ({name, children, inFolder});
const row = (fullName, namespacePrefix = '', manageableState = '') => ({fullName, namespacePrefix, manageableState});

describe('what an import leaves out', () => {
  it('is custom metadata records, org configuration and any settings', () => {
    for (const name of ['CustomMetadata', 'Profile', 'NamedCredential', 'ConnectedApp', 'Settings', 'AccountSettings']) {
      assert.equal(isSkipped(name), true, name);
    }
    for (const name of ['CustomObject', 'CustomLabels', 'ApexClass', 'PermissionSet']) {
      assert.equal(isSkipped(name), false, name);
    }
  });

  it('is what a package owns', () => {
    assert.deepEqual(ownNames('ApexClass', [row('A'), row('B', '', 'unmanaged'), row('C', 'ns', 'installed'), row('D', '', 'released')]),
      ['A', 'B']);
  });

  it('is standard objects and fields, but not a custom metadata type', () => {
    assert.deepEqual(ownNames('CustomObject', [row('Account'), row('Deal__c'), row('Key__mdt'), row('Event__e')]),
      ['Deal__c', 'Key__mdt', 'Event__e']);
    assert.deepEqual(ownNames('CustomField', [row('Account.Name'), row('Account.Tier__c'), row('Deal__c.Name')]), ['Account.Tier__c']);
    assert.deepEqual(ownNames('ListView', [row('Account.All')]), ['Account.All']);
  });
});

describe('the retrieves of an import', () => {
  const names = (reads) => reads.map((types) => types.map(({name}) => name));

  it('are one for each type, an object\'s children apart', () => {
    assert.deepEqual(names(plannedReads([type('ApexClass'), type('CustomObject', ['CustomField', 'ListView'])])),
      [['ApexClass'], ['CustomObject'], ['CustomField'], ['ListView']]);
  });

  it('keep the children that share their parent\'s file with it', () => {
    assert.deepEqual(names(plannedReads([type('SharingRules', ['SharingOwnerRule', 'SharingCriteriaRule'])])),
      [['SharingRules', 'SharingOwnerRule', 'SharingCriteriaRule']]);
  });

  it('leave out a skipped type\'s children with it', () => {
    assert.deepEqual(plannedReads([type('Workflow', ['WorkflowAlert']), type('Profile')]), []);
  });
});
