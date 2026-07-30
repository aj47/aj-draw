# Troubleshooting

## App unreachable

Ask the user to start or restart AJ Draw, then retry `aj-draw status`. Do not inspect connection files or tokens.

## No active project

Run `aj-draw projects list`, then pass `--project <id>` or open the requested project.

## Stale version

Run `aj-draw context` again and rebuild the proposal against the new `project.versionId`. Never retry with the old version.

## Proposal already staged

Run `aj-draw proposal show`. Ask the user whether to accept or reject it before beginning another change.

## Agent busy

Wait and check `aj-draw status`, or use `aj-draw agent cancel` only when the user asks to stop it.

## Command syntax

Run `aj-draw help`. Report the exact error if the supported command still fails.
