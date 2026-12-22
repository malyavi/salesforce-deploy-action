/**
 * What an import takes from an org: every customization that is the org's own,
 * and nothing that belongs to a package, to Salesforce, or to that org alone.
 */

/**
 * The types left out: org configuration rather than customization. Settings,
 * security, identity, sites, and anything that names a secret or one org, none
 * of which belongs in a repository that deploys to it.
 *
 * `CustomMetadata` is here because its records are where orgs commonly keep API
 * keys and endpoints. Their types are custom objects, and still come.
 */
export const SKIPPED_TYPES = new Set([
  'ApexEmailNotifications', 'AppMenu', 'AuthProvider', 'Audience', 'BrandingSet', 'Certificate',
  'CommunityTemplateDefinition', 'CommunityThemeDefinition', 'ConnectedApp', 'CorsWhitelistOrigin',
  'CspTrustedSite', 'CustomMetadata', 'CustomSite', 'Document', 'DuplicateRule', 'EmailServicesFunction',
  'EmbeddedServiceConfig', 'EmbeddedServiceBranding', 'EmbeddedServiceFlowConfig',
  'EmbeddedServiceLiveAgent', 'EmbeddedServiceMenuSettings', 'EventSubscription',
  'ExternalClientApplication', 'ExtlClntAppConfigurablePolicies', 'ExtlClntAppGlobalOauthSettings',
  'ExtlClntAppMobileConfigurablePolicies', 'ExtlClntAppMobileSettings', 'ExtlClntAppOauthConfigurablePolicies',
  'ExtlClntAppOauthSettings', 'ExtlClntAppSamlConfigurablePolicies', 'ExternalCredential',
  'InstalledPackage', 'LightningExperienceTheme', 'ManagedTopics', 'MatchingRules', 'NamedCredential',
  'Network', 'NetworkBranding', 'OauthCustomScope', 'Package', 'PlatformEventSubscriberConfig',
  'Portal', 'Profile', 'ProfilePasswordPolicy', 'ProfileSessionSetting', 'Queue', 'RemoteSiteSetting',
  'Role', 'SamlSsoConfig', 'Scontrol', 'Settings', 'SiteDotCom', 'StandardValueSet',
  'StandardValueSetTranslation', 'Territory2', 'Territory2Model', 'Territory2Rule', 'Territory2Type',
  'TransactionSecurityPolicy', 'Translations', 'UserProvisioningConfig', 'Workflow'
]);

/**
 * The ending of a custom object's or field's name. Salesforce lists its own
 * beside the org's, and only this tells them apart.
 */
const CUSTOM_SUFFIX = /__(c|mdt|e|b|x|xo|pc|share|history|feed|tag|kav|ka|voteStat|viewStat|datacategoryselection)$/i;

/**
 * Whether a type is left out.
 *
 * @param {string} name The type
 * @return {boolean} True for one of the above, and for any kind of settings
 */
export function isSkipped(name) {
  return SKIPPED_TYPES.has(name) || name.endsWith('Settings');
}

/**
 * The retrieves an import makes, each a list of types to read together.
 *
 * One type each, so a large org stays under the ten thousand files a retrieve
 * may hold and a failure costs one type. **A type and its children go
 * together** where they share a file: reading an object's owner rules alone
 * answers a sharing-rules file that holds only those, and it would replace the
 * whole one read a moment before. An object's own children are a file each, and
 * so many that they are read apart.
 *
 * @param {Array<{ name: string, inFolder: boolean, children: string[] }>} described The org's types
 * @return {Array<Array<{ name: string, inFolder: boolean }>>} The retrieves, in order
 */
export function plannedReads(described) {
  return described.filter(({name}) => !isSkipped(name)).flatMap(({name, inFolder, children}) => {
    const types = [{name, inFolder}, ...children.filter((child) => !isSkipped(child)).map((child) => ({
      name: child,
      inFolder: false
    }))];
    return name === 'CustomObject' ? types.map((type) => [type]) : [types];
  });
}

/**
 * The type a folder of another type is listed as.
 *
 * @param {string} name The type kept in folders
 * @return {string} The folder's
 */
export function folderTypeOf(name) {
  return name === 'EmailTemplate' ? 'EmailFolder' : `${name}Folder`;
}

/**
 * The names of a listing that are the org's own.
 *
 * @param {string} type The type listed
 * @param {Array<{ fullName: string, namespacePrefix: string, manageableState: string }>} rows The listing
 * @return {string[]} The names
 */
export function ownNames(type, rows) {
  return rows
    .filter(({namespacePrefix, manageableState}) =>
      !namespacePrefix && (!manageableState || manageableState === 'unmanaged'))
    .map(({fullName}) => fullName)
    .filter((name) => !['CustomObject', 'CustomField'].includes(type) || CUSTOM_SUFFIX.test(name.split('.').pop()));
}
