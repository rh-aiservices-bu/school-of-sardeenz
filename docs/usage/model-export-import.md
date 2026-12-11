# Model export / import

The Models page lets every operator export the whole model catalogue — or import one — as a
portable YAML or JSON document. This is the first consumer of the control plane's shared,
replica-safe status ledger (mirroring the weights placement ledger).

## What it is

Configuration only. The document carries the deployable fields of `ModelRepository.ModelRecord`
(`control-plane/src/services/model-repository.ts:3-20`):

- `modelName`, `displayName`, `servedModelName`, `runnerType`, `modelPath`,
  `requiredMemory`, `deviceType`, `tensorParallel`, `engineConfig` (deprecated,
  pass-through), `engineArgs`, `runtimeModule`, `pinned`, `allowCoLocation`,
  `allowUnsafeWeights`, `allowAutoMove`.

It never carries lifecycle state, instance count, worker or device ids, `currentMemory`,
`lastInferenceAt`, `createdAt` or `updatedAt`.

Instance-only names (Redis instances with no Postgres row) cannot be exported — there is no
configuration to carry. The route logs one warning per such name and omits it, so the table may
show one more row than the file contains. A legacy row with `required_memory IS NULL` is
exported as `requiredMemory: 0` with a warning; importing that entry is rejected (the deploy
rule is `requiredMemory > 0`).

## The document

```yaml
kind: SardeenzModelList
version: 1
exportedAt: '2026-12-10T12:34:56.789Z'
models:
  - modelName: meta-llama/Llama-3.1-8B-Instruct
    displayName: Llama 8B (prod)
    servedModelName: meta-llama/Llama-3.1-8B-Instruct
    runnerType: vllm
    modelPath: /weights/meta-llama/Llama-3.1-8B-Instruct
    requiredMemory: 17179869184
    deviceType: CUDA
    tensorParallel: 1
    engineArgs: ['--max-model-len=8192']
    runtimeModule: vllm-0.21
    pinned: false
    allowCoLocation: false
    allowUnsafeWeights: false
    allowAutoMove: true
```

Absent optional values are omitted, never `null`. Flags at their deploy default are omitted on
export (`pinned`, `allowCoLocation`, `allowUnsafeWeights` when false; `allowAutoMove` when true),
and an entry without a flag imports with that default, so a document without `allowAutoMove`
imports models that allow automatic moves. Duplicates are decided on `modelName` only
(exact, case-sensitive); `displayName` and `servedModelName` may repeat (ADR-020) and are never
uniqueness inputs. Unknown root keys and `exportedAt` are ignored on import.

The file is a wrapper object (not a bare array) so `kind`/`version` gate forward compatibility.

## Export

- Dashboard: the Models toolbar's **Export** menu has **YAML** and **JSON** items for every user
  (also in the empty-state footer for admins, where an empty document is a useful template).
- API: `GET /api/v1/model-export?format=yaml|json` (default `json`), `200` on any replica
  including a follower. Lifecycle, instances, placement, measured memory and timestamps never leave.

## Import modes

- `MERGE` + `KEEP` (default): for each entry, if the name already exists the entry is skipped
  (`SKIP`); otherwise it is created as a stopped model.
- `MERGE` + `REPLACE`: for each matching name stop and delete the existing model, then create
  the entry as a stopped model.
- `REPLACE_ALL` (ignores `onExisting`): stop and delete **every** existing model, then create
  every entry as stopped models.

Imported models are always created in `STOPPED` state — they are not started automatically.
Starting them (individually or in bulk) is an explicit operator action.

`REPLACE_ALL` is a snapshot: a model another operator creates during the run is not in the plan
and is left alone. `REPLACE_ALL` with an empty `models: []` is a valid explicit “delete
everything” (the dialog requires the same confirmation checkbox); `MERGE` with an empty list is
rejected.

Execution order: every `DELETE` in inventory order, then every `CREATE` in document order, then
every `SKIP`. The run is sequential.

## Worked examples

Each example assumes the cluster already has `llama` (configuration row plus one instance) and
`mistral` (row only, stopped); `qwen` is new. The JSON form of the same object behaves
identically — only the file extension changes.

### Merge, keep duplicates (default)

```yaml
kind: SardeenzModelList
version: 1
models:
  - modelName: llama
    runnerType: vllm
    modelPath: /weights/llama
    requiredMemory: 17179869184
  - modelName: qwen
    runnerType: vllm
    modelPath: /weights/qwen
    requiredMemory: 17179869184
```

Plan: `CREATE qwen`, then `SKIP llama`. Nothing is stopped or deleted; `mistral` is untouched
because it is not in the document.

```bash
jq -Rs '{mode:"MERGE", onExisting:"KEEP", document:.}' models.yaml \
  | curl -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" -d @- "$CP_URL/api/v1/model-imports"
```

### Merge, replace duplicates

The same document with the replace checkbox on:

```bash
jq -Rs '{mode:"MERGE", onExisting:"REPLACE", document:.}' models.yaml \
  | curl -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" -d @- "$CP_URL/api/v1/model-imports"
```

Plan: `DELETE llama`, then `CREATE llama` and `CREATE qwen`. `mistral` is untouched (not in the
document). If the `llama` teardown cannot be confirmed, its `DELETE` fails, the configuration
row is retained, and the paired `CREATE llama` fails with `existing model could not be removed`
(the job ends `PARTIAL`) — no second process is started behind an unconfirmed one.

### Replace all

`onExisting` is ignored; every name in the inventory at accept time is deleted first.

```yaml
kind: SardeenzModelList
version: 1
models:
  - modelName: qwen
    runnerType: vllm
    modelPath: /weights/qwen
    requiredMemory: 17179869184
```

```bash
jq -Rs '{mode:"REPLACE_ALL", document:.}' models.yaml \
  | curl -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" -d @- "$CP_URL/api/v1/model-imports"
```

Plan: `DELETE llama`, `DELETE mistral`, then `CREATE qwen`. An empty `models: []` is the valid
explicit “delete everything” (the dialog requires the confirmation checkbox); the same empty
list under `MERGE` is a `400` (“nothing to merge”).

## Validation and the 400 / 409 split

Validation precedes destruction — nothing is stopped, deleted or created unless the whole
document, every entry's weights path, and the preflight over every model to be destroyed all pass.
A failure after execution starts is reported per operation and is never rolled back — re-run the
file (idempotent by construction) to converge.

- `400` `IMPORT_DOCUMENT_INVALID`: `details.reason` `unparseable`, `too-large` (including a
  request body over the 4 MiB transport limit), `too-many-models` or `invalid`; entry failures are
  in `details.errors` (all of them, up to 50). A malformed envelope (`mode`, `document`,
  `onExisting`) is `400` `INVALID_REQUEST` and nothing is parsed.
- `409` `INVALID_STATE`: `details.reason` `import-in-progress` (plus `details.importId` of the
  running job) or `import-blocked` (plus `details.blockers[]`, one `{ modelName, reason, state?,
instanceId? }` per planned delete that cannot proceed; `reason` is `transient-state`,
  `operation-in-progress` or `move-in-progress`). Leader-only (`503` `NOT_LEADER`).

## Limits

- At most `SARDEENZ_MODEL_IMPORT_MAX_MODELS` entries (default 50, 1–200).
- Document text at most `SARDEENZ_MODEL_IMPORT_MAX_DOCUMENT_BYTES` UTF-8 bytes (default
  1048576, 1024–1048576); the dashboard also refuses a file over 1 MiB before upload
  (`File.size`). The HTTP body is 4 MiB on both hops so the JSON-escaped document fits; a larger
  configured cap could never be carried, so the knob can only tighten the contract's 1 MiB limit.

## Failure semantics

No rollback after execution starts: a failed create after a successful delete leaves the name gone,
reported as one failed operation out of the summary (`{status}.summary`, plus the per-operation
`state`/`message`). `INTERRUPTED` means a leader change resolved the job; completed operations keep
their result, the `RUNNING` operation failed with “interrupted by leader change” — re-run the file
(and the BFF invalidates `['models']` whenever `status.updatedAt` changes so rows appear live, and
on the terminal transition).

## Curl recipes

Export:

```bash
curl -H "Authorization: Bearer $TOKEN" "$CP_URL/api/v1/model-export?format=yaml" -o models.yaml
curl -H "Authorization: Bearer $TOKEN" "$CP_URL/api/v1/model-export?format=json" -o models.json
```

Import (embed the file text as one string; the same recipe works for either download):

```bash
jq -Rs '{mode:"MERGE", onExisting:"KEEP", document:.}' models.yaml \
  | curl -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" -d @- "$CP_URL/api/v1/model-imports"

jq -Rs '{mode:"MERGE", onExisting:"KEEP", document:.}' models.json \
  | curl -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" -d @- "$CP_URL/api/v1/model-imports"
```

Poll:

```bash
curl -H "Authorization: Bearer $TOKEN" "$CP_URL/api/v1/model-imports/<importId>"
```
