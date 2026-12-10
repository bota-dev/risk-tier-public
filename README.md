# risk-tier-public

The `risk-tier` pull-request check for Bota's public repositories (api-sdk, app-sdk, bota-cli, examples).

GitHub cannot run a required workflow stored in a private repository inside a public one, so this public
repository carries a copy of the check. The scripts, configuration and action are not edited by hand: they are generated from the
private source by `scripts/export-risk-tier-public.mjs`, and every change arrives as a pull request.

The two workflows are kept by hand. An organization ruleset runs `.github/workflows/risk-tier-required.yml` from this repository at a pinned
commit, so a pull request in a target repository cannot change the check.
