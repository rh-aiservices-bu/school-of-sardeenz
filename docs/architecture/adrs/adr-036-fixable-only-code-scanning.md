# ADR-036: Code Scanning Reports Only Findings With an Upstream Fix

## Status

Accepted. Implements [#354](https://github.com/rh-aiservices-bu/school-of-sardeenz/issues/354).
Amends [ADR-030](adr-030-platform-image-signing-and-scanning.md) decision 2: the code-scanning
report carries only findings that have an upstream fix, and the unfiltered all-severity scan of the
same digest is retained as a workflow artifact. The publish gate (the non-report half of ADR-030
decision 2), the digest pins, the keyless signature and `.trivyignore.yaml`'s role
(decisions 1, 3–5) are unchanged.

## Context

ADR-030 decision 2 uploads CRITICAL-unfixed and every HIGH finding to GitHub code scanning. Measured
on 2026-11-28 the board held **2,354 open alerts**, of which **44 (1.9 %) had an upstream fix**;
2,310 were unfixed and owned by the distro vendor, and none had ever been triaged (0 dismissed,
0 closed). Only **17** alerts were fixable CRITICAL/HIGH. At that ratio the board is not a review
queue: nothing on it gets looked at, and a genuinely fixable finding is indistinguishable from the
vendor backlog.

Two mechanics produced that board:

- **The report scan did not filter on fixability.** It ran `ignore-unfixed: 'false'`, so every
  vendor-owned finding became an alert.
- **`trivy-action` discards the severity filter for SARIF by default.** With `format: sarif` the
  action unsets `TRIVY_SEVERITY` unless `limit-severities-for-sarif: 'true'` is passed (pinned
  `v0.36.0`, `entrypoint.sh`), so the upload is all-severities whatever `severity:` says — the
  2,354 alerts are the all-severity set, not the 407 CRITICAL/HIGH the workflow appears to request.

`.trivyignore.yaml` is the wrong place to fix this: it is the gate's exception channel, and every
entry needs a statement, a removing issue and an `expired_at` date (decision 3). A suppression list
of 2,300 vendor-owned findings would be unmaintainable and would hide the next fixable finding in
its own noise. The filter belongs in the report scan itself.

## Decision

1. **The code-scanning report carries only findings with an upstream fix, at CRITICAL/HIGH.** Every
   report scan in both publish workflows sets `severity: CRITICAL,HIGH`, `ignore-unfixed: 'true'`
   and `limit-severities-for-sarif: 'true'` — the last is what makes a severity filter apply to a
   SARIF upload at all. The step id (`scan-report`), the output file (`trivy-<role>.sarif`) and the
   upload category (`trivy-<role>`) are unchanged, so alert identity and history survive; alerts
   absent from the newest analysis of a category close.
2. **The unfiltered inventory is kept as a workflow artifact.** Each job adds a `scan-inventory`
   step — same action pin, `version` and digest reference as the report scan, `format: sarif`,
   `ignore-unfixed: 'false'`, `severity: UNKNOWN,LOW,MEDIUM,HIGH,CRITICAL` — writing
   `trivy-<role>-full.sarif`, uploaded by `actions/upload-artifact` as `trivy-<role>-full-sarif`
   with `retention-days: 30`. It passes **no** `trivyignores`: Trivy loads a YAML ignorefile only
   when it is named with `--ignorefile`, so the artifact is complete by construction. It runs after
   the report scan and **before** the gate, so a gate failure still leaves the inventory behind.
3. **The gate is unchanged.** `severity: CRITICAL`, `ignore-unfixed: 'true'`, `exit-code: '1'`,
   `format: table`, `trivyignores: .trivyignore.yaml`: a fixable CRITICAL still fails the publish,
   and signing, promotion and the staging-tag logic stay unreachable after a failure (decision 4).
   It remains the only scan whose exit code can fail the job.
4. **`.trivyignore.yaml` keeps its role and its content.** It is read by the filtered report scan and
   by the gate only, and remains the exception channel for a *fixable* finding: `expired_at` is
   enforced by Trivy and asserted by `tests/container-images/verify-runtime-packaging.mjs`. This
   amendment adds no entry and relaxes nothing.

## Consequences

- **Positive:** the board becomes a short, actionable list — 17 fixable CRITICAL/HIGH alerts of
  2,354 at the 2026-11-28 triage, 8 of 2,330 once #350 and #353 closed the 24 npm rows — while the
  vendor-owned inventory stays retrievable per published digest for 30 days without any triage work.
  Alert identity is preserved, so dismissed findings stay dismissed and the unfixed ones close as
  their image is re-analysed.
- **Negative/costs:** the all-severity view is no longer on the board; an operator who wants the
  complete picture downloads the artifact, and after 30 days it is gone until the image is
  republished. The board converges only when an image is re-published, so the unfixed alerts stay
  open until the next full `Publish platform images` run. One more Trivy execution per image per
  publish.
- **Neutral:** the five scan-step job comments now read "three scans, one gate" instead of "two
  scans, one gate", both workflow supply-chain headers describe the three runs,
  `containers/README.md` says the digest is scanned three times and names the inventory artifact,
  and `.trivyignore.yaml`'s header records that the inventory scan reads no ignorefile.

## Non-goals

- **Scan freshness:** Trivy still runs only when an image is published, so a deployed digest is not
  re-scanned between merges; a scheduled re-scan is its own issue.
- **Runner images:** vLLM/MLServer SIFs stay outside ADR-030 (decision 6); see #138.
- **Build changes** that remove fixable findings (#350–#353): this ADR only changes where findings
  are reported.
- **The two unfixed CRITICALs** `CVE-2026-129483` (cyrus-sasl) and `CVE-2023-45853` (zlib1g): they
  belong on the threat model's accepted-risk list (see #337 / `docs/architecture/threat-model.md`),
  never in a suppression file.
- **`.trivyignore.yaml` content** and the gate's strictness (decision 3).
