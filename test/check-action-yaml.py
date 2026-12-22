# -*- coding: utf-8 -*-
"""Checks that both action definitions are valid YAML and shaped like one, and
that the published workflows are ones other repositories can call.

The unit tests read those files with regular expressions, which is enough to
catch a missing input mapping but cannot notice that the file no longer parses —
an unquoted `${{ ... }}` at the start of a value, or a colon inside an
unquoted description, is invalid YAML that a regular expression reads happily.
So a real parser runs over it once, in CI, where installing one is free.
"""
import sys

import yaml

REQUIRED_TOP_LEVEL = ("name", "description", "runs")
ACTIONS = ("action.yml", "import/action.yml")
# Each published workflow, and its one job.
WORKFLOWS = {".github/workflows/deploy.yml": "deploy", ".github/workflows/import.yml": "import"}


def workflow_problems(path: str, job_name: str) -> list:
    """What would stop a published workflow being called, or loosen what its job may do."""
    with open(path, encoding="utf-8") as handle:
        workflow = yaml.safe_load(handle)

    problems = []
    # YAML 1.1 reads the bare key `on` as the boolean true.
    if list(workflow.get(True) or {}) != ["workflow_call"]:
        problems.append("%s must run by `workflow_call` alone." % path)
    if workflow.get("permissions") != {}:
        problems.append("%s must give its jobs no permission by default." % path)
    expected = {job_name: {"contents": "write", "id-token": "write"}}
    granted = {name: job.get("permissions") for name, job in (workflow.get("jobs") or {}).items()}
    if granted != expected:
        problems.append("%s grants %r; expected %r." % (path, granted, expected))
    return problems


def action_problems(path: str) -> list:
    """What is wrong with an action definition."""
    with open(path, encoding="utf-8") as handle:
        action = yaml.safe_load(handle)

    problems = []

    for key in REQUIRED_TOP_LEVEL:
        if not action.get(key):
            problems.append("There is no `%s`." % key)

    runs = action.get("runs") or {}
    if runs.get("using") != "composite":
        problems.append(
            "`runs.using` is %r; every action in this family is composite so that it "
            "needs no bundled dependencies." % runs.get("using")
        )

    steps = runs.get("steps") or []
    if not steps:
        problems.append("`runs.steps` is empty.")
    for index, step in enumerate(steps):
        if "run" in step and not step.get("shell"):
            problems.append("Step %d runs a command with no `shell:`, which GitHub refuses." % index)

    for name, spec in (action.get("inputs") or {}).items():
        if not isinstance(spec, dict):
            problems.append("The `%s` input is not a mapping." % name)
            continue
        description = spec.get("description") or ""
        if "${{" in description:
            # GitHub evaluates expressions anywhere in an action definition,
            # descriptions included, and refuses to load the whole file when
            # one does not resolve: "Unrecognized named-value: 'steps'".
            problems.append(
                "The `%s` input's description contains a ${{ }} expression. "
                "GitHub evaluates those even in a description and refuses to load the action. "
                "Describe it in words instead." % name
            )
        default = spec.get("default")
        if default is not None and not isinstance(default, str):
            # A bare `true` or `30` is a boolean or an integer to YAML, and an
            # action's inputs are strings: the mismatch shows up as a comparison
            # that never matches rather than as an error.
            problems.append(
                "The `%s` input's default is %r, which is a %s. Quote it: an input is a string."
                % (name, default, type(default).__name__)
            )

    for name, spec in (action.get("outputs") or {}).items():
        if not isinstance(spec, dict) or not spec.get("value"):
            problems.append("The `%s` output has no `value`." % name)

    return problems


def main() -> int:
    problems = []
    for path in ACTIONS:
        problems.extend("%s: %s" % (path, problem) for problem in action_problems(path))
    for path, job_name in WORKFLOWS.items():
        problems.extend(workflow_problems(path, job_name))

    for problem in problems:
        print("::error::%s" % problem)
    if problems:
        return 1
    print("The actions and the published workflows parse and are shaped as GitHub and their callers need.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
