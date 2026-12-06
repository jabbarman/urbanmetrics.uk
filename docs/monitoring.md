# Monitoring

## Monitoring objectives

Catch these failures automatically:
- upstream unavailable
- stale dataset based on the source period, not the publisher re-index time
- schema drift / missing required fields
- partial geography loss within a layer
- build or deployment failure
- live-site regression on key journeys

## Scheduled checks

### Upstream checks

Run on a schedule in GitHub Actions:
- fetch each active v1 dataset endpoint
- fetch each active file-download source or generated boundary dependency
- verify the required fields still exist on the records that matter for the map
- verify the latest source period for each layer is within that layer's threshold
- verify geometry-bearing datasets still provide the full expected WMCA ward coverage
- verify reference-geometry joins still resolve every expected mapped area for file-based health layers
- classify failures as `freshness`, `schema`, `request`, or `runtime`
- for reference-joined layers, report the boundary vintage/checksum and expected, observed, missing, duplicate, and suppressed LSOA counts; any code-set change is a review gate

### Data refresh checks

After each refresh:
- validate generated artifact counts
- select the latest complete source period before publishing when an upstream releases a newer but incomplete period
- fail if any expected ward drops out or loses required geometry/value fields
- write refreshed artifacts into `data/generated` and `public/generated`
- commit those artifacts back to `main` only when the refresh passes, so production can actually serve the new data

Refresh is isolated per layer. If one source fails request, schema, completeness, or geography validation, the sync keeps that layer's last successful generated artifact, marks its status with the validation failure, and continues refreshing independent layers. The separate upstream monitor still fails and alerts for the affected source, so partial publication does not hide degradation.

If a newer source period exists upstream but is structurally incomplete, the refresh path may fall back to the latest complete period so publication can continue. The upstream monitor should still fail in that situation so the partial release is visible rather than hidden.

### Live-site checks

Run against the deployed site:
- homepage returns `200`
- map page renders core layer controls
- `/status` and `/api/health` return expected payloads
- `/api/health` must be `ok` or `warning`; `degraded` is treated as a failing smoke result
- at least one layer metadata panel renders source and freshness text

## Alert routing

Recommended initial route:
- Discord webhook for failures with actionable context

Failure message should include:
- failing job name
- dataset id or endpoint summary when available
- failure class: `freshness`, `schema`, `request`, `runtime`, `deployment`, or `smoke`
- the first useful remediation step
- a direct link to the failing workflow run

## Freshness policy

Layer metadata should declare one of:
- `monthly`
- `quarterly`
- `annual`
- `irregular`
- `decennial`

Monitoring thresholds are defined per layer, not globally, and they are evaluated from the source period (`latestSourceDate`) rather than Birmingham City Observatory's `data_processed` timestamp.

Examples:
- monthly layer: alert after 45-90 days without a new source period depending on the publication lag of the source, unless the source itself is documented as paused
- quarterly layer: alert after 120 days
- annual layer: alert after 450 days
- irregular layer: alert when the source becomes unavailable or schema changes, not just because no new issue has been published

For some structurally lagged context layers, the source period is expected to trail the publication year by a substantial margin. In those cases, the layer may be treated as `referenceOnly` so it remains visible to users without forcing the overall operational status into `degraded`.

## Runbooks

### Upstream timeout

1. retry from CI once
2. if retry succeeds, log as transient
3. if retry fails, hold the last published artifact, mark degraded, and alert

### Schema drift or partial coverage loss

1. freeze publication of refreshed artifacts
2. attach the unexpected field or coverage summary to the workflow output
3. update the adapter only after reviewing the source change

### File-download or lookup failure

1. verify the publication file URL still resolves
2. verify the expected geography and measure fields still exist
3. inspect unmatched geography names before relaxing any lookup rules
4. keep the previous artifact live until the join path is corrected

For Midlands LSOA context, verify the ONS boundary and lookup still produce the same approved two-region code set, then verify each official source has exactly one valid value for every scoped LSOA. Do not fill gaps, join by name, or aggregate values into the existing ward workspace. If the boundary or lookup download fails, the refresh can use the committed Midlands boundary and lookup together after validating their approved scope. The refresh reports use of cached geography; the upstream monitor still checks the live ONS inputs and alerts on failure. When intentionally changing the boundary vintage or source URLs, review the approved area checksum and update the committed cache pair together.

For NHS Talking Therapies, also verify that the series page still exposes a latest-publication link and that the resolved publication page still links the monthly `activity_performance.csv` asset. If the series or publication request returns HTTP 403, refresh attempts the pinned official September 2026 CSV and runs the normal measure, geography, and freshness checks. It reports the fallback and keeps any already-published newer month. The upstream monitor still alerts on HTTP 403. A changed link or markup, a CSV failure, or a data validation failure does not trigger the pinned CSV fallback.

### Stale data

1. verify the source has not intentionally paused publication
2. keep the existing artifact live
3. surface the stale warning in the UI and status page
4. if the layer remains important, replace it with a fresher source rather than masking the degradation

### Deployment regression

1. inspect build logs
2. roll back to the last green deployment if needed
3. keep monitoring alerts active until smoke checks recover
