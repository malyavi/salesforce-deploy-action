# salesforce-deploy-action

Deploys changed Salesforce metadata to an org, and records what reached it — so
the next deployment diffs from what is **live** rather than from what was
pushed.

```yaml
- uses: actions/checkout@v7
  with:
    fetch-depth: 0

- uses: malyavi/salesforce-deploy-action@v1
  with:
    jwt-key: ${{ secrets.SF_JWT_KEY }}
    username: ${{ vars.SF_USERNAME }}
    client-id: ${{ vars.SF_CLIENT_ID }}
    instance-url: ${{ vars.SF_INSTANCE_URL }}
    before-sha: ${{ github.event.before }}
```

The job needs `contents: write`, because a successful run moves a tag.

## The anchor tag, which is the point of this action

A delta deployment needs a commit to diff from, and the obvious candidate — the
previous commit on the branch — answers the wrong question. `github.event.before`
says what was **pushed**. What matters is what was **deployed**, and the two
diverge the moment a run fails, is cancelled, or is filtered out by a workflow's
`paths:`. From then on, every later delta silently omits the components that
never made it: the org falls behind the source, and nothing in any log says so.

So a successful run moves a tag — `ci/deployed/<environment>` by default — to the
commit it deployed, and the next run diffs from there. A tag moved only on
success cannot drift that way.

Four details follow from that:

- **A check-only run never moves it.** Nothing reached the org, so the tag would
  be claiming a deployment that did not happen, and the next real delta would
  start too late.
- **A run with nothing to deploy moves it anyway.** The org already matches the
  commit, so leaving the tag behind would make every later delta re-diff from a
  commit applied long ago — and grow for as long as nobody notices.
- **A tag the target does not descend from is ignored.** After a force-push or a
  branch reset it describes history that is no longer there, so the run falls
  back to `before-sha` and says so in the log.
- **An import moves it too**, because the org already has what was read from it.
  It leaves the tag alone while a change may be waiting to be deployed; see
  [Copying an org into its repository](#copying-an-org-into-its-repository).

## What a run does

1. Installs the Salesforce CLI and sfdx-git-delta.
2. Resolves the base: `base-sha`, else the anchor tag, else `before-sha`, else
   the commit's first parent.
3. Builds the delta — and **finishes green without logging in** when nothing
   deployable changed, moving the anchor forward.
4. Authenticates, prunes the deletions the org has already applied, rewrites
   flow deletions into ones the org accepts, and deploys.
5. Moves the anchor and writes the job summary.

`mode: full` skips the delta and deploys the whole source directory. That is the
bootstrap — a delta only carries what changed, so an org that has never received
the full tree fails on components no diff ever touches — and the way back after
an org has drifted. A full run carries **no** deletions, because it has no diff
to derive them from.

## Promoting a validation instead of deploying

A pull request validated with
[salesforce-validation-action](https://github.com/malyavi/salesforce-validation-action)
has already had its package compiled and its tests run by the org, and the org
keeps that result for ten days. With `quick-deploy: true`, a deployment of the
same change is **promoted** from that validation — `sf project deploy quick` —
rather than run again with its tests, which for a production org with a long
suite is most of the run.

```yaml
- uses: malyavi/salesforce-deploy-action@v1
  with:
    jwt-key: ${{ secrets.SF_JWT_KEY }}
    username: ${{ vars.SF_USERNAME }}
    client-id: ${{ vars.SF_CLIENT_ID }}
    before-sha: ${{ github.event.before }}
    quick-deploy: 'true'
```

The validation action records a passing run as an annotated tag,
`ci/validated/<environment>/<tree>`, whose message says what was validated:
the job id, the two commits and their trees, the package directories, the
handling of deletions and whitespace, and the test level. Named by the **tree**
on purpose: a pull request is validated as its merge commit, which is never the
commit that lands on the branch, but a squash, a rebase and a merge all produce
the same tree as long as the base did not move. So "nothing changed since the
validation" is a lookup.

A validation is promoted only when it is **the same package**:

- the tree it validated is the tree being deployed, and the tree it diffed from
  is the tree the anchor points at — what the org has;
- it covered the same `source-dirs`, with the same `destructive-changes` and
  `ignore-whitespace`;
- it ran at least this run's `test-level` — the level this run would actually
  use, so a UI-only change validated without tests is promoted by a
  deployment that would skip them too;
- it is less than ten days old, and the org still reports it as a succeeded
  validation — which is also how a validation that ran against a different org
  is caught.

Anything short of that deploys afresh, with the tests, and the summary says
which condition failed. A quick deploy the org refuses before starting — the
validation expired between the check and the request — falls through the same
way. One that starts and fails is a failed deployment, reported as one.

The anchor moves after a promoted deployment exactly as after any other. A
check-only run never promotes, because a quick deploy is a real deployment, and
`mode: full` has no delta to match a validation against.

The validation side needs `record-validation: true` on the validation action and
`contents: write` in its workflow; the two default to the same tag prefix.

## Without an org login: deploying through Malyavi

An org connected to Malyavi can be deployed to with nothing stored in the
repository: no key, no connected app, no secret. Call the published workflow
from one of your own, on pushes to the branch registered with Malyavi:

```yaml
name: Deploy
on:
  push:
    branches: [main]
    paths: ['force-app/**']

jobs:
  malyavi:
    permissions:
      contents: write   # a successful deployment moves the anchor tag
      id-token: write   # the job proves to Malyavi which workflow it is
    uses: malyavi/salesforce-deploy-action/.github/workflows/deploy.yml@v2.6.0
    with:
      org-id: 00Dxx0000001gERAAY
      malyavi-url: https://malyavi.example   # as Malyavi gives it for the org
```

| Input | Default | What it does |
| --- | --- | --- |
| `org-id` | — | The org's 18-character id. This repository must be registered with Malyavi for it. |
| `malyavi-url` | — | Malyavi's address, `https` and with no trailing slash. The workflow file Malyavi writes when deployments are turned on holds the right one. |
| `source-dirs` | `force-app` | The package directories. Give the validate workflow the same ones, or its validations cannot be promoted. |
| `test-level` | `RunLocalTests` | The Apex tests a deployment runs. Production takes nothing below the default; a sandbox may take `NoTestRun`. |
| `api-version` | `68.0` | Used only to write a project file for a repository that has none. |

It deploys the commit that was pushed, as a delta from the anchor tag, and
promotes the validation that
[salesforce-validation-action](https://github.com/malyavi/salesforce-validation-action)'s
published workflow recorded for the pull request, when it covers exactly this
delta. The check is named after both jobs, as in `malyavi / Deploy to the org`.

- **Name the release in full.** Malyavi signs for the releases it accepts, by
  their exact tag: `@v2`, a branch or a commit is refused.
- **A copy of the workflow is refused**, edited or not, and so is any event but a
  push to the registered branch.
- **One deployment at a time.** A push during a deployment waits for it, and never
  cuts it short. When several are waiting, GitHub keeps the newest and cancels the
  others; its delta starts from the anchor, so it carries their changes too.

### How it reaches the org

With `malyavi-org-id` in place of a credential, which is what the workflow
passes, the action builds the package with the CLI and makes every call to the
org itself. For each one it shows Malyavi the identity token GitHub signs for
the job, and is answered an access token and a proof
([DPoP](https://www.rfc-editor.org/rfc/rfc9449)) good for one request within a
few minutes. The package goes from the runner to Salesforce; Malyavi never sees
it. What is decided around those calls — the delta, the pruning, the flows, the
test level, the validation to promote, the anchor — is the same code in both
modes.

A refusal by Malyavi is the run's failure, in Malyavi's own words. A proof that
expired, a cap on requests and a lost connection are tried again, each time with
a new proof.

The error a refused run ends with is titled `malyavi-refused`, which GitHub's API
answers as the annotation's `title`. That covers a run Malyavi declined, one where
Malyavi or GitHub's identity token could not be reached, and a workflow file whose
`malyavi-org-id` or `malyavi-url` is missing or malformed: none of them says
anything about the changes. A deployment that failed has no such title. Match on
the title, never on the wording.

**A request that starts a deployment is the exception.** When its connection
drops, or Salesforce answers with an error of its own, the org may have started
the deployment all the same, and only the answer names it. So it is not sent
again, and a quick deploy that ends that way is not replaced by a full
deployment: one push never deploys twice. The run fails, leaves the anchor where
it was and says to look at Deployment Status in Setup. Once nothing is running
there, run the job again; it deploys the same delta, whether or not the first
one arrived.

The input also works in a workflow of your own, but Malyavi does not sign for
one: it is there for the published workflow.

### What keeps the token safe

- **None of the repository's code runs in the job.** Not its package scripts, and
  not through the CLI, which is installed from an empty directory, where the
  repository's `.npmrc` does not apply.
- **No input changes the commit, the org's address or a command.**
- **The identity token is good only where it is sent.** Malyavi's address is an
  input, so an edit to the calling workflow can change it. The token is made out
  to that same address, and Malyavi refuses one made out to any other. A redirect
  is not followed.
- **Nothing is sent to an address that is not Salesforce's.** The org's address
  comes with each proof, and has to be `https` on a `my.salesforce.com` host.
- **Commands the action runs do not see the job's tokens.**
- **The package holds only the repository's files.** A symbolic link, a source
  directory or a `replaceWithFile` that leads outside the checkout stops the run,
  and so does an `sfdx-project.json` that cannot be read.
- **The access token is masked, held in memory and left alone.** The run never
  logs out or revokes it: it is the org's own connection to Malyavi, which other
  work uses too.

## Copying an org into its repository

A repository can start from what its org already is. Call the published import
workflow from one of your own, run by hand on the branch registered with Malyavi:

```yaml
name: Import
on:
  workflow_dispatch:

jobs:
  malyavi:
    permissions:
      contents: write   # the run commits what it read and moves the anchor tag
      id-token: write   # the job proves to Malyavi which workflow it is
    uses: malyavi/salesforce-deploy-action/.github/workflows/import.yml@v2.6.0
    with:
      org-id: 00Dxx0000001gERAAY
      malyavi-url: https://malyavi.example   # as Malyavi gives it for the org
```

| Input | Default | What it does |
| --- | --- | --- |
| `org-id` | — | The org's 18-character id. This repository must be registered with Malyavi for it. |
| `malyavi-url` | — | Malyavi's address, `https` and with no trailing slash. The workflow file Malyavi writes when deployments are turned on holds the right one. |
| `source-dirs` | `force-app` | The package directories. A component the repository holds is updated where it is; a new one goes to `main/default` in the first. |
| `api-version` | `68.0` | The API version components are read in, and that of the project file written for a repository that has none. |

It lists every metadata type, retrieves the org's own components one type at a
time and commits them to the branch with `[skip ci]`, so the org is not deployed
back into itself. Run again, it commits only what changed in the org since.
Something deleted in the org stays in the repository. A large org takes a while:
the job may run for three hours.

**The anchor tag moves to the import's commit**, `ci/deployed/<branch>`, so the next
deployment and the next pull request's validation carry only what changes after it.
It moves when there was nothing to commit as well, so running the import again gives
a repository imported by an older release its tag. The run's summary says where the
tag points, or why it was not moved:

- **It stays while a change may be waiting to be deployed**, since moving it would
  leave that change out for good. The next deployment then carries the change and
  what was imported with it. The import has just read the org, so it goes by that and
  not by who committed what: the tag moves when every file that differs from the
  tagged commit is exactly as this run read it. A file from another org's import, or
  of a type that could not be read, keeps it where it is. So does one an earlier
  import brought in and the org has since lost: delete it, or let a deployment put it
  back.
- **A change the import undid is named.** A component changed on the branch and not
  deployed is set back to what the org has, as any other, and no deployment would
  bring the change back.
- **A repository with no tag gets one**, and the summary names the files that were
  not read from the org. They count as deployed from then on. No deployment would
  have carried them before either: the first one starts from its own push.
- **It stays when the import fails**, and when the branch does not take the commit.

**A deployment that finishes while the import runs stops it**, before anything is
committed: some of what was read may be older than what was deployed. Run it again.
One still running when the import ends cannot be seen, so import when none is; the
files it was deploying are then among those the summary names as undone.

**A type that cannot be read does not stop the rest**, and neither does a folder
of reports, dashboards or email templates. The run's summary names it and why,
beside the count of every type that was imported. Types that share a file, such as
the kinds of sharing rule, are imported together or not at all, so a file in the
repository is never replaced by part of one.

The run fails when nothing could be read, when Malyavi declines, and when the
branch was changed or deployed meanwhile, which running it again settles. When
Malyavi cannot be reached, the run keeps asking for about five minutes before it
gives up.

**What it leaves out:**

- What a package owns, and Salesforce's standard objects and fields. Custom fields
  and other customizations on a standard object are read.
- The configuration of the org itself: settings, profiles, certificates, connected
  apps, named credentials and the like, which name secrets or one org.
  [`lib/import-scope.mjs`](lib/import-scope.mjs) holds the list.
- **Custom metadata records**, since orgs often keep keys and endpoints in them.
  Their types are imported. To keep a record in the repository, retrieve it
  yourself and commit it: `sf project retrieve start --metadata
  CustomMetadata:My_Type.My_Record`.

**Labels and Apex are imported, and can hold a secret too.** Look through them
before sharing the repository.

The rules of the deploy workflow hold here: name the release in full, a copy is
refused, and none of the repository's code runs. They matter more, because the
SOAP Metadata API has one address for everything it does. A proof for a read
would do for a deployment, so Malyavi signs one for this workflow alone, and the
code behind it sends four calls, none of which changes the org.

## A UI-only change skips the Apex tests

When every component in the delta — added, modified or deleted — is a
`LightningComponentBundle`, `AuraDefinitionBundle`, `ApexPage`, `ApexComponent`
or `EmailTemplate`, the deployment runs at `NoTestRun` whatever `test-level`
asked for, and the summary says so. These types are HTML, CSS and JavaScript;
no Apex test can observe a change to any of them, so running the suite could
only ever report something the change did not cause. An org accepts a no-test
deployment of a package that carries no Apex, production included. One Apex
class, field or flow anywhere in the delta and the configured level stands, as
it does for `mode: full`, which has no delta to inspect.

The validation action applies the same rule and records the level it ran, so
with `quick-deploy` on the two agree: a UI-only validation is promoted, and a
validation that skipped tests for a delta this deployment would test is not.

## Inputs

### The credential

The JWT bearer flow, an sfdx auth URL, or an org connected to Malyavi. An
incomplete credential is refused by name, before anything is installed, and so is
a credential passed together with `malyavi-org-id`.

| Input | Default | What it does |
| --- | --- | --- |
| `jwt-key` | — | Private key, as PEM or base64-encoded PEM. |
| `username` | — | Username to authenticate as. |
| `client-id` | — | Consumer key of the connected app. |
| `instance-url` | `https://login.salesforce.com` | `https://test.salesforce.com` for a sandbox. |
| `auth-url` | — | An sfdx auth URL instead of the three above. |
| `malyavi-org-id` | — | The 18-character id of an org connected to Malyavi, instead of a credential. For the published workflow; see above. |
| `malyavi-url` | — | Malyavi's address. Required with `malyavi-org-id`, and not used without it. |
| `org-alias` | `deploy-target` | Alias for the duration of the run; also names the key file. |

### What to deploy

| Input | Default | What it does |
| --- | --- | --- |
| `mode` | `delta` | `full` deploys the whole source directory. |
| `check-only` | `false` | Runs the same deployment and tests and saves nothing. |
| `quick-deploy` | `false` | Promote a recorded validation that covers exactly this delta, instead of running the tests again. |
| `validation-tag-prefix` | `ci/validated` | Where the validation action records under; the environment and the tree follow it. |
| `source-dirs` | `force-app` | The package directories to deploy. Several get one flag each, so a repository with more than one produces a single delta whose manifest resolves a component in either. |
| `base-sha` | the anchor tag | Overrides the base entirely. |
| `before-sha` | — | The push event's own `before`, used when there is no anchor yet. |
| `head-sha` | `github.sha` | The commit to deploy. |
| `ignore-whitespace` | `true` | Whether a whitespace-only change counts. |
| `destructive-changes` | `post` | `post`, `pre` or `ignore`. |
| `prune-destructive` | `true` | Drop deletions the org has already applied. |
| `retire-flows` | `true` | Rewrite flow deletions into ones the org accepts: every version, deactivated first. |
| `test-level` | `RunLocalTests` | Production accepts nothing less for a package with Apex in it; a sandbox may take `NoTestRun`. A UI-only delta runs at `NoTestRun` regardless; see above. |
| `tests` | — | Classes for `RunSpecifiedTests`. |
| `wait-minutes` | `30` | How long to wait for the org. |
| `poll-interval` | `30` | The longest pause, in seconds, between two readings of the deployment's status; at least 5. Each reading is one API request; see below. |
| `api-version` | from `sfdx-project.json` | Only used when rewriting a pruned manifest. |

### The anchor and the run

| Input | Default | What it does |
| --- | --- | --- |
| `move-anchor` | `true` | Off for a deployment that is not this environment's own history. |
| `tag-prefix` | `ci/deployed` | The environment is appended to it. |
| `anchor-tag` | — | The full tag name, when prefix and environment do not compose it. |
| `environment` | the branch | Names the anchor tag and appears in the summaries. |
| `install-toolchain` | `true` | Off for a repository that pins the CLI itself. |
| `sf-cli-version`, `sgd-version` | `latest` | Versions to install. |
| `logout` | `true` | Revoke the session and delete the key when the run ends. Nothing to do with `malyavi-org-id`, where there is no session of the run's own. |
| `label` | `Deployment` | How the run names itself. |
| `working-directory` | `.` | Directory holding the project. |
| `github-token` | `github.token` | Reads the history and moves the tag. |

## Outputs

| Output | What it holds |
| --- | --- |
| `outcome` | `passed`, `failed` or `skipped`. |
| `deploy-id` | The deployment's job id. |
| `promoted-from` | The validation's job id, when the run promoted one — empty when it ran the tests. |
| `deployed-sha` | The commit the anchor now records — empty when it did not move. |
| `anchor-tag` | The tag this run used. |
| `components`, `deletions`, `base-sha` | The size and origin of the delta. |
| `manifest-path`, `destructive-path` | The generated manifests. |

The delta outputs are published **before** the org is touched, so a later step
can upload the manifests even when the deployment failed.

## Pruning deletions

`destructiveChanges.xml` comes from the git diff alone, so it lists everything
the branch removed whether or not the component is still in the org — and
deleting one that is not there is a hard error. Removing a custom object takes
its layouts with it, so a later commit tidying up the orphaned layout files
describes a deletion the org performed months ago.

The check **fails open**: a type that cannot be listed keeps all of its members,
so a spurious listing failure behaves like no pruning rather than silently
skipping a deletion that was genuinely required.

## Deleting flows

The org refuses the deletion of a flow by its bare name, which is how
sfdx-git-delta lists it — "insufficient access rights on cross-reference id" —
for two reasons. A flow is deleted **version by version**: since API 44 each
version is its own component, and the bare name deletes none of them. And an
**active** flow cannot be deleted at all; deploying a version as `Obsolete` or
`Draft` does not change that, since it adds an inactive version and leaves the
active one running.

So each deleted flow is looked up in the org, and its deletion is rewritten to
name every version the org holds (`My_Flow-1`, `My_Flow-2`, …). An active one also
gets a `FlowDefinition` with `activeVersionNumber` 0 in the package, which a
change can also carry itself. The deactivation takes effect inside the
deployment, check-only or not, so the tests of whatever replaces the flow run
without it, and the deletions are post-destructive, so they run after it, in the
same transaction. A failure anywhere rolls all of it back.

A flow whose versions cannot be read keeps its deletion as it was.
`retire-flows: false` turns this off. Paused or failed flow interviews that
reference a version still block its deletion; they have to be cleared in the org.

The validation action rewrites the package the same way, so a validation of a change
that deletes a flow can still be promoted.

## Concurrency

Serialize per environment and let runs queue rather than cancelling them
mid-deployment: killing the runner leaves CloudFormation's Salesforce equivalent
— the deployment itself — still rolling forward with nobody watching.

```yaml
concurrency:
  group: deploy-${{ github.ref_name }}
  cancel-in-progress: false
```

A cancelled job still cancels the org-side deployment: the job id is read out of
the CLI's output as it appears and saved to the job environment, so the cleanup
step can cancel it even when the process that started it is gone. Releases up to
2.3.0 sent the cancel with a `--no-prompt` that `sf project deploy cancel` does
not take; the CLI refused it before the org was asked, so every cancelled run, and
every run that gave up waiting, left its deployment running in the org.

## Asking the org how the deployment is going

Twice a minute, not every second. The CLI's own `--wait` reads the status once a
second for as long as the org works, and every reading is a request against the
org's daily API allowance: a deployment that ran the Apex tests for fifteen
minutes spent about nine hundred of them on asking, so a Developer Edition org's
15,000 a day lasted a handful of merges. The deployment — a quick deploy
included — is started with `--async` instead, its status read with
`sf project deploy report` five, ten and twenty seconds in and then every
`poll-interval` seconds (30 by default), each reading a line in the job log, and
once it ends the CLI prints the full report — components, failures and tests —
as it did when it waited itself. The same fifteen minutes cost about
thirty-five requests. A reading that fails is tried again; after five in a row,
or once `wait-minutes` has passed, the run cancels the deployment and fails.

## Requirements

- **`fetch-depth: 0`** on the checkout; the delta reads history.
- **`contents: write`** to move the anchor tag.
- **Node 20 or newer**, which every GitHub-hosted runner has.
- A connected app with the JWT flow enabled, an sfdx auth URL, or an org
  connected to Malyavi.

## Development

```bash
npm test                           # unit suite, no dependencies
python3 test/check-action-yaml.py  # the actions and the published workflows parse
node test/convert-smoke.mjs        # the import's use of the CLI installed here
test/fixtures/setup.sh /tmp/fix    # a three-branch repository to run against
```

The smoke job runs the action five times against that fixture — no credential,
through Malyavi without the identity permission, an empty delta, a real delta
with `quick-deploy` on and nothing recorded, and a check-only run — and asserts
that the last one left the anchor alone. No org and no tag is involved; what
happens inside a deployment is Salesforce's own behaviour.

`test/modes.test.mjs` runs the whole script with a credential and through Malyavi
over the same change, against a stand-in for the CLI and for the network that
answer from one description of an org (`test/fixtures/org.mjs`), and holds the
outputs, the summary and the anchor to be the same.

`test/import.test.mjs` runs the whole import against a stand-in for Malyavi, the
org, GitHub's tags and the CLI's library, and holds the anchor to move or stay as
described above. The library itself is the CLI's own and may change
with its version, so CI installs the version the import workflow pins and runs
`test/convert-smoke.mjs` with it: change the pin and that is what says whether
the import still works.

`lib/` shares files with the validation action, each repository keeping its own
copy. A change to one of them belongs in both.

## Releasing

The published workflows name this action by its own release tag, so they always
move together:

1. Set the new version in `package.json`, in the `uses:` line of
   `.github/workflows/deploy.yml` and `import.yml`, and in this file's two
   examples that call them; a test fails while they differ. The tag does not
   exist yet, so neither workflow can be run from the branch.
2. Merge, then make sure **immutable releases** are on in the repository's
   settings, and turn them on if they are not: Malyavi trusts a tag to mean the
   code it was given for. The setting covers only releases published while it is
   on; v2.3.1 and earlier can still be changed.
3. Publish the release from an up-to-date `main`, with the number `package.json`
   has there, and check that GitHub marks it immutable:

   ```bash
   git switch main && git pull --ff-only
   gh release create "v$(node -p 'require("./package.json").version')" --target "$(git rev-parse HEAD)" --generate-notes
   ```

   The command reads the number so that it cannot differ. Published on GitHub's
   page instead, compare the two first: a release whose files name another version
   calls that one, and cannot be corrected.
4. Add the tag to the releases Malyavi accepts. Until then every run of it is
   refused.
5. Move the `v2` tag, which callers with a credential follow.

### Withdrawing a release

A release with a fault in it is withdrawn at Malyavi, not here. Take its tag off
the list of accepted releases and deploy that: from then on every request from a
run of it is refused, the ones in progress included, and callers see the refusal
as the reason their deployment failed. A deployment the org had already started
carries on there without being followed, and its anchor does not move; the
failure names it and points at Deployment Status in Setup. Do it
before publishing the fix if the fault could expose a token. Then release the
fix under a new version and have callers change the tag they name. An immutable
release cannot be edited, and a deleted one's tag cannot be used again, so do
not try to repair it in place; mark it as withdrawn in its notes.
