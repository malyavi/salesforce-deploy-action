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

Three details follow from that:

- **A check-only run never moves it.** Nothing reached the org, so the tag would
  be claiming a deployment that did not happen, and the next real delta would
  start too late.
- **A run with nothing to deploy moves it anyway.** The org already matches the
  commit, so leaving the tag behind would make every later delta re-diff from a
  commit applied long ago — and grow for as long as nobody notices.
- **A tag the target does not descend from is ignored.** After a force-push or a
  branch reset it describes history that is no longer there, so the run falls
  back to `before-sha` and says so in the log.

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

Either the JWT bearer flow or an sfdx auth URL. An incomplete one is refused by
name, before anything is installed.

| Input | Default | What it does |
| --- | --- | --- |
| `jwt-key` | — | Private key, as PEM or base64-encoded PEM. |
| `username` | — | Username to authenticate as. |
| `client-id` | — | Consumer key of the connected app. |
| `instance-url` | `https://login.salesforce.com` | `https://test.salesforce.com` for a sandbox. |
| `auth-url` | — | An sfdx auth URL instead of the three above. |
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
| `logout` | `true` | Revoke the session and delete the key when the run ends. |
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

## Development

```bash
npm test                           # unit suite, no dependencies
python3 test/check-action-yaml.py  # action.yml parses and maps every input
test/fixtures/setup.sh /tmp/fix    # a three-branch repository to run against
```

The smoke job runs the action four times against that fixture — no credential,
an empty delta, a real delta with `quick-deploy` on and nothing recorded, and a
check-only run — and asserts that the last one left the anchor alone. No org
and no tag is involved; what happens inside a deployment is Salesforce's own
behaviour.
