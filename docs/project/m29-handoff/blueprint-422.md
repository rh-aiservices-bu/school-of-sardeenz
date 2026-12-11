# Implementation Blueprint — #422 Dashboard: Rebalancing page (mode switch, pressured devices, recommendations)

Worktree: `/home/user/school-of-sardeenz/.claude/worktrees/issue-422` (branch `feat/422-rebalancing-dashboard`,
HEAD `8f13e60` = #415 + #416 + #419; **not** #417/#418/#421). All paths below are relative to that worktree.

## Verified facts the design rests on

- Contract is final (#415): `packages/contracts/specs/control-plane.yaml:1589–1850` (4 paths), schemas
  `RebalancingMode`/`RebalancingSettings`/`RebalanceRecommendation`/`PressuredDevice`/`RebalancingStatus`
  (`:4006–4350`), `RebalanceStateChangedReason/Data` (`:4906–4936`), `RebalanceConflictReason` +
  `RebalanceConflictErrorResponse` (`:5111–5139`), `ClusterMemory.workers[].memorySource` (`:3985`,
  `MemorySource` enum `nvml|simulated`, absent = unknown = not measured). Generated runtime enums already
  exported from `@sardeenz/types` (`packages/types/src/index.ts:42–51`): `MemorySource`, `RebalancingMode`,
  `RebalancingSettingsSource`, `RebalanceSignal`, `RebalanceRecommendationStatus`, `PressuredDeviceRemedy`
  (`no_target = "no-target"`), `RebalancingStatusPolicy`, `RebalanceConflictReason`,
  `RebalanceStateChangedReason`, plus `ConflictReason`, `ClusterEventType.REBALANCE_STATE_CHANGED`.
  **No spec edit, no codegen, no Rust mirror** (dashboard-only issue; `proxy/` untouched).
- #417's merged route (`git show milestone-M29:control-plane/src/routes/rebalancing.ts`): GET → 200
  `RebalancingStatus` (thresholds constants, empty lists until #421); PUT → 400 `INVALID_REQUEST` for a bad
  body, 200 `RebalancingSettings` (`source: stored`, `updatedBy` = asserted actor, `service` when none),
  503 `DATABASE_ERROR` from the settings service. Matches the contract exactly.
- BFF actor forwarding needs **no new code**: `ControlPlaneClient.proxyRequest`
  (`dashboard/server/clients/control-plane.ts:177–233`) builds its own headers, sets `X-Sardeenz-Actor` /
  `X-Sardeenz-Actor-Roles` only for non-GET and only from the ALS store, whose single writer is
  `authenticate` → `setActor(user.username, user.roles)` after `jwtVerify` (`server/plugins/auth.ts:139`).
  An inbound browser `x-sardeenz-actor` header is never copied. Every new client method goes through
  `this.request()` so the ADR-037 retry (503 **NOT_LEADER** / 502 / 504 / transport only, `:384–391`) and
  `x-request-id` apply; a `503 DATABASE_ERROR` is **not** retried and is returned verbatim.
- SSE relay (`server/routes/events.ts:84–88`): the `{prefix}:cluster-events` channel is
  `JSON.parse` → `JSON.stringify` verbatim, no type allowlist. `REBALANCE_STATE_CHANGED` passes through.
  **No change to `events.ts`** (one pass-through test added).
- `requireRole('admin-readonly')` admits `admin` too; `requireRole` is a no-op with `AUTH_MODE=none`
  (`plugins/auth.ts:143–162`). The e2e harness runs `AUTH_MODE: 'none'` (`e2e/fixtures.ts:87`), so the
  read-only role is covered by BFF route tests and component tests, **not** e2e.
- SPA: `api/client.ts` `request()` throws `ApiError(status, message, code, details)` (`:67–135`).
  `useEventStream.ts:71` switch is where event → query invalidation lives. `useAuth().isAdmin` is the
  role gate (`contexts/AuthContext.tsx:263`, true in `none` mode).
- e2e SSE comes from the BFF bridging Redis, so events are published with
  `testRedis.publishClusterEvent({ type, timestamp, data })` (`e2e/helpers/redis.ts:167`), exactly as
  `e2e/weights-placement.spec.ts` does. The mock control plane (`e2e/mocks/control-plane.ts`) is extended
  with the four rebalancing routes.

---

## 1. File-by-file change list

### BFF (`dashboard/server/`)

#### 1.1 `dashboard/server/clients/control-plane.ts` — modify

Add after `getClusterMemory` (~line 655), same shape as `moveInstance`/`cancelWeightsPlacement`:

```ts
/** ADR-045: rebalancing status. A read: any replica answers. */
async getRebalancing(signal?: AbortSignal): Promise<ProxyResult> {
  return this.request('GET', '/api/v1/rebalancing', undefined, signal);
}

/** Not leader-gated upstream; a 503 DATABASE_ERROR is returned (never retried) — nothing stored. */
async setRebalancingMode(
  mode: ControlPlaneComponents['schemas']['RebalancingMode'],
  signal?: AbortSignal,
): Promise<ProxyResult> {
  const body: ControlPlaneComponents['schemas']['RebalancingModeUpdateRequest'] = { mode };
  return this.request('PUT', '/api/v1/rebalancing/mode', body, signal);
}

/** Leader-gated upstream: a 503 NOT_LEADER is retried by `request()` (ADR-037). Bodyless. */
async applyRecommendation(id: string, signal?: AbortSignal): Promise<ProxyResult> {
  return this.request(
    'POST',
    `/api/v1/rebalancing/recommendations/${encodeURIComponent(id)}/apply`,
    undefined,
    signal,
  );
}

async dismissRecommendation(id: string, signal?: AbortSignal): Promise<ProxyResult> {
  return this.request(
    'POST',
    `/api/v1/rebalancing/recommendations/${encodeURIComponent(id)}/dismiss`,
    undefined,
    signal,
  );
}
```

#### 1.2 `dashboard/server/routes/rebalancing.ts` — create

Exemplar: `dashboard/server/routes/weights.ts:1–100` (composeUpstreamSignal / try-finally / `reply.code(status).send(data)`).

```ts
import type { FastifyInstance } from 'fastify';
import { RebalancingMode } from '@sardeenz/types';
import { composeUpstreamSignal } from '../clients/upstream-signal.js';
import { BffError } from '../errors.js';
import type { RouteDeps } from './deps.js';

/** `RebalanceRecommendation.id` is `format: uuid`; checked here so a malformed id never leaves the BFF. */
export const RECOMMENDATION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MODES: readonly string[] = Object.values(RebalancingMode);

export function isRebalancingMode(value: unknown): value is RebalancingMode {
  return typeof value === 'string' && MODES.includes(value);
}

export function registerRebalancingRoutes(app: FastifyInstance, deps: RouteDeps): void { … }
```

Routes (each: `const upstream = composeUpstreamSignal(deps.config.upstreamTimeoutMs, reply); try { … return reply.code(status).send(data); } finally { upstream.done(); }`; **no Redis fallback** — a BffError from the client propagates as 502/504):

| Method + path                                       | preHandler                                              | Validation (before any upstream call)                                                                                                                                                                                               | Upstream                                                                                              |
| --------------------------------------------------- | ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `GET /api/rebalancing`                              | `[app.authenticate, app.requireRole('admin-readonly')]` | —                                                                                                                                                                                                                                   | `getRebalancing(signal)`                                                                              |
| `PUT /api/rebalancing/mode`                         | `[app.authenticate, app.requireRole('admin')]`          | `const body = request.body as { mode?: unknown } \| null \| undefined; if (!body \|\| typeof body !== 'object' \|\| !isRebalancingMode(body.mode)) throw BffError.invalidRequest('mode must be one of: off, advisory, automatic');` | `setRebalancingMode(body.mode, signal)` — forwards **only** `{ mode }` (the client rebuilds the body) |
| `POST /api/rebalancing/recommendations/:id/apply`   | `[…, app.requireRole('admin')]`                         | `if (!RECOMMENDATION_ID_PATTERN.test(request.params.id)) throw BffError.invalidRequest('recommendationId must be a UUID');`                                                                                                         | `applyRecommendation(id, signal)`                                                                     |
| `POST /api/rebalancing/recommendations/:id/dismiss` | `[…, app.requireRole('admin')]`                         | same id check                                                                                                                                                                                                                       | `dismissRecommendation(id, signal)`                                                                   |

Upstream status and body (incl. `code`, `details.reason`) are passed through unchanged: 200/202, 400
`INVALID_REQUEST`, 404 `REBALANCE_RECOMMENDATION_NOT_FOUND`/`MODEL_NOT_FOUND`/`WORKER_NOT_FOUND`, 409
`INVALID_STATE` + `details.reason`, 503 `DATABASE_ERROR` / `NOT_LEADER` (after retries) / `PLACEMENT_FAILED`.
Comment on the PUT: "a 503 DATABASE_ERROR means the mode was not stored; returned as-is". Generic route
types: `app.put<{ Body: unknown }>`, `app.post<{ Params: { id: string } }>`.

#### 1.3 `dashboard/server/server.ts` — modify

`import { registerRebalancingRoutes } from './routes/rebalancing.js';` (after the weights import, line 26)
and `registerRebalancingRoutes(app, deps.routes);` after `registerWeightsRoutes(app, deps.routes);` (line 144).

`server/routes/events.ts`, `plugins/auth.ts` (no new SSE route → `SSE_TOKEN_PATHS` unchanged),
`request-context.ts`, `errors.ts`: **unchanged**.

### SPA (`dashboard/src/`)

#### 1.4 `dashboard/src/api/client.ts` — modify

- Type aliases beside the others (after line 34) and add them to the `export { type … }` block:
  ```ts
  type RebalancingStatus = ControlPlaneComponents['schemas']['RebalancingStatus'];
  type RebalancingSettings = ControlPlaneComponents['schemas']['RebalancingSettings'];
  type RebalanceRecommendation = ControlPlaneComponents['schemas']['RebalanceRecommendation'];
  type PressuredDevice = ControlPlaneComponents['schemas']['PressuredDevice'];
  ```
- Import the enum type: `import { type ControlPlaneComponents, type RebalancingMode } from '@sardeenz/types';`
- New `api.rebalancing` group after `weights` (line ~453):
  ```ts
  rebalancing: {
    get: (signal?: AbortSignal) => request<RebalancingStatus>('/rebalancing', { signal }),
    setMode: (mode: RebalancingMode) =>
      request<RebalancingSettings>('/rebalancing/mode', {
        method: 'PUT',
        body: JSON.stringify({ mode }),
      }),
    apply: (id: string) =>
      request<RebalanceRecommendation>(
        `/rebalancing/recommendations/${encodeURIComponent(id)}/apply`,
        { method: 'POST' },
      ),
    dismiss: (id: string) =>
      request<RebalanceRecommendation>(
        `/rebalancing/recommendations/${encodeURIComponent(id)}/dismiss`,
        { method: 'POST' },
      ),
  },
  ```

#### 1.5 `dashboard/src/hooks/useRebalancing.ts` — create

Exemplars: `hooks/useModels.ts:17–36` (query + SSE-aware interval), `hooks/useWeightsPlacements.ts:36–55` (mutations).

```ts
export const REBALANCING_QUERY_KEY = ['rebalancing'] as const;

export function useRebalancing() {
  const sseStatus = useEventStreamStatus();
  return useQuery({
    queryKey: REBALANCING_QUERY_KEY,
    queryFn: ({ signal }) => api.rebalancing.get(signal),
    // Changes arrive as REBALANCE_STATE_CHANGED (useEventStream); the poll keeps the measured
    // used/total figures of open episodes fresh and covers a degraded stream.
    refetchInterval: sseStatus === 'degraded' ? 2_000 : 10_000,
  });
}

export function useSetRebalancingMode(); // mutationFn: (mode: RebalancingMode) => api.rebalancing.setMode(mode)
export function useApplyRecommendation(); // mutationFn: (id: string) => api.rebalancing.apply(id)
export function useDismissRecommendation(); // mutationFn: (id: string) => api.rebalancing.dismiss(id)
```

- `useSetRebalancingMode`: `onSuccess: (settings) => queryClient.setQueryData<RebalancingStatus>(REBALANCING_QUERY_KEY, (old) => (old ? { ...old, settings } : old))`; `onSettled: () => void queryClient.invalidateQueries({ queryKey: REBALANCING_QUERY_KEY })`.
- Apply / dismiss: `onSuccess: (record) => setQueryData(…, old => old ? { ...old, recommendations: old.recommendations.map(r => r.id === record.id ? record : r) } : old)`; `onSettled` invalidates `['rebalancing']` (so a 409 also refetches) **and** `['models']` for apply only.
  No Redis fallback / `reportFallback` (the GET has none).

#### 1.6 `dashboard/src/hooks/useEventStream.ts` — modify

In the switch (after the `WEIGHTS_PLACEMENT_*` cases, before `NOTIFICATION`, ~line 150):

```ts
case ClusterEventType.REBALANCE_STATE_CHANGED:
  // ADR-045: a change signal only (data is RebalanceStateChangedData); refetch the status.
  void queryClient.invalidateQueries({ queryKey: ['rebalancing'] });
  break;
```

#### 1.7 `dashboard/src/utils/rebalancing.ts` — create (pure helpers, unit-tested)

```ts
import {
  ConflictReason,
  MemorySource,
  RebalanceConflictReason,
  RebalanceRecommendationStatus,
} from '@sardeenz/types';
import { ApiError, type ClusterMemory, type RebalanceRecommendation } from '../api/client';

export const SYSTEM_REBALANCER_ACTOR = 'system:rebalancer';

/** PROPOSED/APPLYING first, then history; server order (newest first) kept inside each group. */
export function isActiveRecommendation(r: RebalanceRecommendation): boolean; // PROPOSED || APPLYING
export function orderRecommendations(records: RebalanceRecommendation[]): RebalanceRecommendation[];
// [...records.filter(isActive), ...records.filter(r => !isActive(r))]  (stable, no re-sort)

/** Integer-safe percent for the meter: 0 when total is 0, clamped to [0, 100]. */
export function usedPercent(usedBytes: number, totalBytes: number): number;

/** Workers the balancer cannot see: memorySource !== 'nvml' (absent = unknown = not measured). */
export function unmeasuredWorkerIds(memory: ClusterMemory | undefined): string[];
// (memory?.workers ?? []).filter(w => w.memorySource !== MemorySource.nvml).map(w => w.workerId)

/** i18n key (in the `rebalancing` namespace) + values for a failed apply/dismiss. */
export function recommendationErrorMessage(err: unknown): {
  key: string;
  values?: Record<string, string>;
};
```

`recommendationErrorMessage` rules, in order:

1. `err instanceof ApiError && err.status === 409` → `reason = err.details?.['reason']`; if `typeof reason === 'string'` and it is in `Object.values(ConflictReason)` ∪ `Object.values(RebalanceConflictReason)` → `{ key: \`errors.conflict.${reason}\` }`, else `{ key: 'errors.conflict.unknown' }`.
2. `ApiError` 404 → `{ key: 'errors.notFound' }`.
3. `ApiError` 503 with `code === 'NOT_LEADER'` → `{ key: 'errors.notLeader' }`; with `code === 'PLACEMENT_FAILED'` → `{ key: 'errors.placementFailed' }`.
4. `ApiError` 400 → `{ key: 'errors.invalidTarget', values: { message: err.message } }`.
5. `ApiError` 403 → `{ key: 'errors.forbidden' }`.
6. otherwise → `{ key: 'errors.generic', values: { message: err instanceof Error ? err.message : String(err) } }`.

#### 1.8 `dashboard/src/utils/state-colors.ts` — modify

Add (same style as `getModelStateColor`):

```ts
export function getRecommendationStatusColor(
  s: RebalanceRecommendationStatus,
): 'blue' | 'teal' | 'green' | 'red' | 'grey';
// PROPOSED blue, APPLYING teal, APPLIED green, FAILED red, DISMISSED grey, EXPIRED grey, default grey
export function getRemedyColor(r: PressuredDeviceRemedy): 'grey' | 'blue' | 'teal' | 'orange';
// pending grey, recommended blue, moving teal, dismissed grey, no-target orange, default grey
```

Colour is never the only carrier: every label renders its translated text.

#### 1.9 `dashboard/src/pages/Rebalancing/` — create (named exports, PF6 only, `--pf-t--` tokens only)

Exemplars: page shell `pages/Weights/WeightsPage.tsx:187–296`; table + per-row admin buttons + Label
helper `pages/Weights/WeightsPlacements.tsx:26–150`; confirmation modal
`pages/Models/ModelList.tsx:934–952` (Modal small + ModalHeader + ModalBody + ModalFooter, primary then
`variant="link"` cancel via `tCommon('actions.cancel')`); toggle group
`components/ModelsPlacementPanel.tsx:1271–1294` (`onChange={(_e, selected) => { if (selected) … }}`);
used/total meter `pages/Workers/WorkerDetail.tsx:91–104`; worker link `pages/Workers/WorkerList.tsx:64`.

**`RebalancingPage.tsx`** — `export function RebalancingPage()`; `useTranslation('rebalancing')`, `useAuth().isAdmin`,
`useRebalancing()`, `useClusterMemory()`.
Layout `<PageSection><Flex direction column gap gapLg>`:

1. Title h1 `page.title` + `<Content component="p">` `page.description`.
2. `isPending` → `<Spinner size="xl" aria-label={t('page.title')} />`.
3. `error` → `<Alert variant="danger" isInline title={t('errors.loadFailed')}>` body:
   `error instanceof ApiError && error.status === 503 && error.code === 'DATABASE_ERROR'` ? `t('errors.databaseUnavailable')`
   : `error.message`. Rendered whenever `error` is set; the sections below still render when `data` exists (react-query keeps last data).
4. When `data`:
   - `data.breaker.open` → `<Alert variant="warning" isInline title={t('breaker.title')}>` body
     `openUntil ? t('breaker.body', { count: consecutiveFailures, until: formatDateTime(openUntil) }) : t('breaker.bodyNoUntil', { count })`.
   - `unmeasuredWorkerIds(memory.data).length > 0` → `<Alert variant="info" isInline isPlain title={t('notice.unmeasured.title')}>{t('notice.unmeasured.body', { workers: ids.join(', ') })}</Alert>`.
   - `<RebalancingModeCard status={data} isAdmin={isAdmin} />`
   - `settings.mode === RebalancingMode.off` → `<EmptyState headingLevel="h2" titleText={t('off.title')}><EmptyStateBody>{t('off.body')}</EmptyStateBody></EmptyState>`;
     else `<PressuredDevicesTable devices={data.pressuredDevices} />`.
   - `<RecommendationsTable records={data.recommendations} isAdmin={isAdmin} />` when
     `settings.mode !== off || data.recommendations.length > 0` (history stays visible after turning off).

**`RebalancingModeCard.tsx`** — `export function RebalancingModeCard({ status, isAdmin }: { status: RebalancingStatus; isAdmin: boolean })`.

- `<Card><CardTitle>` `mode.title`; `<ToggleGroup aria-label={t('mode.ariaLabel')}>` with three
  `<ToggleGroupItem text={t(\`mode.options.${m}\`)} buttonId={\`rebalancing-mode-${m}\`} isSelected={settings.mode === m} isDisabled={!isAdmin || setMode.isPending} onChange={(_e, selected) => { if (selected) requestMode(m); }} />`for`[off, advisory, automatic]` (order fixed; Tab order = visual order).
- `requestMode(m)`: `m === RebalancingMode.automatic` → `setConfirmOpen(true)`; else `setMode.mutate(m, { onError: setModeError })`.
- Under the group: `<Content component="p">{t(\`mode.description.${settings.mode}\`)}</Content>`; then
`settings.source === RebalancingSettingsSource.stored && settings.updatedBy && settings.updatedAt`→`<Content component="small">{t('mode.lastChanged', { actor: settings.updatedBy, time: formatDateTime(settings.updatedAt) })}</Content>`;
`source === default`→`<Content component="small">{t('mode.sourceDefault')}</Content>`.
- `!isAdmin` → `<Content component="small">{tCommon('auth.readOnlyAction')}</Content>`.
- Error (local `modeError: unknown`, cleared on the next request): `<Alert variant="danger" isInline title={t('mode.errors.title')}>`
  body `ApiError 503 && code === 'DATABASE_ERROR'` → `t('mode.errors.notStored')`; else `t('mode.errors.failed', { message })`.
- Thresholds (read-only) `<DescriptionList isHorizontal isCompact>` with groups:
  `thresholds.policy` → `t(\`thresholds.policyValue.${status.policy}\`)`;
`thresholds.memory`→`t('thresholds.value', { threshold: memoryThresholdPercent, target: memoryReleaseTargetPercent })`;
`thresholds.pool`→ same with pool fields;`thresholds.debounce`→`t('thresholds.debounceValue', { count: debounceTicks })`;
followed by `<Content component="small">{t('thresholds.help')}</Content>`.
- Confirm modal: `<Modal variant={ModalVariant.small} isOpen={confirmOpen} onClose={close} aria-label={t('mode.confirm.title')}>`
  `<ModalHeader title={t('mode.confirm.title')} titleIconVariant="warning" />` `<ModalBody>{t('mode.confirm.body')}</ModalBody>`
  footer: `<Button variant="primary" isLoading={setMode.isPending} onClick={() => setMode.mutate(automatic, { onSuccess: close, onError: (e) => { setModeError(e); close(); } })}>{t('mode.confirm.submit')}</Button>` + `<Button variant="link" onClick={close}>{tCommon('actions.cancel')}</Button>`.

**`PressuredDevicesTable.tsx`** — `export function PressuredDevicesTable({ devices }: { devices: PressuredDevice[] })`.

- Title h2 `devices.title`. Empty → `<EmptyState headingLevel="h3" titleText={t('devices.empty.title')}><EmptyStateBody>{t('devices.empty.body')}</EmptyStateBody></EmptyState>`.
- `<Table aria-label={t('devices.tableLabel')} variant="compact">`; columns (`devices.columns.*`): worker, device, signal, usage, since, remedy. Row key `${workerId}:${deviceIndex}`.
  - worker: `<Link to={\`/workers/${encodeURIComponent(d.workerId)}\`}>{d.workerId}</Link>`
  - device: `t('devices.gpu', { index: d.deviceIndex })`
  - signal: `t(\`signal.${d.signal}\`)`
  - usage: `<Progress value={usedPercent(d.usedBytes, d.totalBytes)} size={ProgressSize.sm} measureLocation={ProgressMeasureLocation.none} aria-label={t('devices.usageAria', { index: d.deviceIndex, workerId: d.workerId })} />` then `<Content component="small">{t('devices.usage', { used: formatBytes(d.usedBytes), total: formatBytes(d.totalBytes), percent: formatPercentage(d.usedBytes, d.totalBytes) })}</Content>` (figures in text; bar is redundant visual, not the only carrier).
  - since: `formatDateTime(d.since)`
  - remedy: `<Label color={getRemedyColor(d.remedy)} isCompact>{t(\`devices.remedy.${d.remedy}\`)}</Label>`; when `d.remedy === PressuredDeviceRemedy.no_target`also`<Content component="small">{t('devices.noTargetHelp')}</Content>`.

**`RecommendationsTable.tsx`** — `export function RecommendationsTable({ records, isAdmin }: { records: RebalanceRecommendation[]; isAdmin: boolean })`.

- Title h2 `recommendations.title`. Empty → EmptyState h3 `recommendations.empty.title` / `.body`.
- Local state: `applyTarget: RebalanceRecommendation | null`, `actionError: { modelName: string; kind: 'apply' | 'dismiss'; message: string; variant: 'warning' | 'danger' } | null`.
- Above the table, when `actionError`: `<Alert variant={variant} isInline title={t(kind === 'apply' ? 'recommendations.applyFailed' : 'recommendations.dismissFailed', { modelName })} actionClose={<AlertActionCloseButton onClose={() => setActionError(null)} />}>{message}</Alert>`; variant `warning` for 409, else `danger`. Message = `t(key, values)` from `recommendationErrorMessage(err)`.
- `<Table aria-label={t('recommendations.tableLabel')} variant="compact">` over `orderRecommendations(records)`, key `r.id`. Columns (`recommendations.columns.*`): status, model, move, reason, footprint, created, initiatedBy, and `actions` **only when `isAdmin`**.
  - status: `<Label color={getRecommendationStatusColor(r.status)} isCompact icon={r.status === APPLYING ? <Spinner size="sm" /> : undefined}>{t(\`recommendations.status.${r.status}\`)}</Label>`; FAILED with `failureReason`→`<Content component="small">{t('recommendations.failureReason', { reason: r.failureReason })}</Content>`.
  - model: `<Link to={\`/models/${encodeURIComponent(r.modelName)}\`}>{r.modelName}</Link>`
  - move: from `<Link to=/workers/{trigger.workerId}>` + ` ` + `t('recommendations.gpu', { index: trigger.deviceIndex })`, an `<ArrowRightIcon aria-hidden />` (`@patternfly/react-icons`), to `<Link to=/workers/{target.workerId}>` + `t('recommendations.gpus', { count: target.deviceIndices.length, indices: target.deviceIndices.join(', ') })`. Add a visually readable `aria-label`-free text separator: wrap the arrow in `<span aria-hidden>` and add `<span className="pf-v6-screen-reader">{t('recommendations.to')}</span>`.
  - reason: `t('recommendations.reason', { signal: t(\`signal.${trigger.signal}\`), percent: formatPercentage(trigger.usedBytes, trigger.totalBytes), used: formatBytes(trigger.usedBytes), total: formatBytes(trigger.totalBytes), threshold: trigger.thresholdPercent, target: trigger.releaseTargetPercent })`then`<Content component="small">{t(r.sufficient ? 'recommendations.sufficient' : 'recommendations.partial')}</Content>`.
  - footprint: `formatBytes(r.footprintBytes)`; created: `formatDateTime(r.createdAt)`.
  - initiatedBy: `!r.initiatedBy` → `—`; `=== SYSTEM_REBALANCER_ACTOR` → `t('recommendations.initiatedBySystem')`; else the actor string.
  - actions (`isActionCell`), only for `r.status === PROPOSED`: `<Button variant="primary" size="sm" aria-label={t('recommendations.applyAria', { modelName })} onClick={() => setApplyTarget(r)} isDisabled={apply.isPending || dismiss.isPending}>{t('recommendations.apply')}</Button>` and `<Button variant="secondary" size="sm" aria-label={t('recommendations.dismissAria', { modelName })} isLoading={dismiss.isPending && dismiss.variables === r.id} isDisabled={apply.isPending || dismiss.isPending} onClick={() => dismiss.mutate(r.id, { onError: (e) => showError('dismiss', r, e) })}>{t('recommendations.dismiss')}</Button>` (no confirmation for dismiss).
- `<ApplyRecommendationModal record={applyTarget} isPending={apply.isPending} onCancel={() => setApplyTarget(null)} onConfirm={() => apply.mutate(applyTarget.id, { onSuccess: () => setApplyTarget(null), onError: (e) => { setApplyTarget(null); showError('apply', record, e); } })} />`.
  Success clears `actionError`.

**`ApplyRecommendationModal.tsx`** — `export function ApplyRecommendationModal({ record, isPending, onConfirm, onCancel })` (`record: RebalanceRecommendation | null`, open iff non-null). Mirrors `components/MoveModelModal.tsx:130–150,222–237` conventions: `Modal variant={ModalVariant.small} aria-label={t('applyModal.title')}`, `ModalHeader title={t('applyModal.title')}`, body `<p>{t('applyModal.description', { modelName, instanceId: sourceInstanceId, from: …, to: … })}</p><p>{t('applyModal.explain')}</p>` (`from` = `${trigger.workerId} ${t('recommendations.gpu', …)}`, `to` likewise with `gpus`), footer primary `t('applyModal.submit')` ("Move instance", same as `detail.move.submit`) with `isLoading={isPending}`, `variant="link"` `tCommon('actions.cancel')`.

#### 1.10 `dashboard/src/App.tsx` — modify

`import { RebalancingPage } from './pages/Rebalancing/RebalancingPage';` and, after the `/weights` route (line 141),
`<Route path="/rebalancing" element={<RebalancingPage />} />` (no `AdminRoute`: both roles).

#### 1.11 `dashboard/src/components/AppLayout.tsx` — modify

In the **Fleet** `NavGroup` (unconditional; ~line 238), after the Workers `NavItem`:

```tsx
<NavItem
  style={NAV_ITEM_STYLE}
  itemId="/rebalancing"
  isActive={location.pathname.startsWith('/rebalancing')}
  onClick={() => void navigate('/rebalancing')}
>
  {t('nav.rebalancing')}
</NavItem>
```

#### 1.12 i18n

- `dashboard/src/locales/en/common.json` — `nav.rebalancing: "Rebalancing"`.
- `dashboard/src/i18n.ts` — import `rebalancingEn from './locales/en/rebalancing.json'`, add `'rebalancing'` to `ns` and `rebalancing: rebalancingEn` to `resources.en`; add `rebalancing — Rebalancing page` to the header comment.
- `dashboard/src/locales/en/rebalancing.json` — create (every string the page renders; keys exactly as referenced above):

```json
{
  "page": {
    "title": "Rebalancing",
    "description": "When a GPU stays under measured memory pressure, the control plane can move one model to a GPU with more free memory. Choose whether it only recommends moves or makes them by itself."
  },
  "mode": {
    "title": "Mode",
    "ariaLabel": "Rebalancing mode",
    "options": { "off": "Off", "advisory": "Advisory", "automatic": "Automatic" },
    "description": {
      "off": "Off: GPU memory pressure is not tracked, and nothing is recommended or moved.",
      "advisory": "Advisory: when a GPU stays under memory pressure, a move is recommended here for an administrator to apply or dismiss.",
      "automatic": "Automatic: when a GPU stays under memory pressure, the control plane moves a model to another GPU by itself and records the move here."
    },
    "lastChanged": "Last changed by {{actor}} at {{time}}",
    "sourceDefault": "No mode has been set yet; the deployment default is in effect.",
    "errors": {
      "title": "Mode not changed",
      "notStored": "The settings database is unavailable, so the mode was not stored. Nothing changed.",
      "failed": "The mode could not be changed: {{message}}"
    },
    "confirm": {
      "title": "Turn on automatic rebalancing?",
      "body": "In automatic mode the control plane starts moving models between GPUs by itself, without asking, whenever a GPU stays under memory pressure. Each move starts a replacement instance on the target GPU first; the source keeps serving until traffic has moved.",
      "submit": "Turn on automatic"
    }
  },
  "thresholds": {
    "policy": "Policy",
    "policyValue": { "pressure-relief": "Pressure relief" },
    "memory": "GPU memory",
    "pool": "KV cache pool",
    "value": "Move above {{threshold}}%, until below {{target}}%",
    "debounce": "Debounce",
    "debounceValue_one": "{{count}} consecutive check",
    "debounceValue_other": "{{count}} consecutive checks",
    "help": "Thresholds are set at deployment time and cannot be changed here."
  },
  "breaker": {
    "title": "Automatic moves are paused",
    "body_one": "{{count}} automatic move failed, so automatic moves are paused until {{until}}. Recommendations can still be applied manually.",
    "body_other": "{{count}} automatic moves failed in a row, so automatic moves are paused until {{until}}. Recommendations can still be applied manually.",
    "bodyNoUntil_one": "{{count}} automatic move failed, so automatic moves are paused. Recommendations can still be applied manually.",
    "bodyNoUntil_other": "{{count}} automatic moves failed in a row, so automatic moves are paused. Recommendations can still be applied manually."
  },
  "notice": {
    "unmeasured": {
      "title": "Some GPUs are not monitored",
      "body": "Rebalancing only watches GPUs with measured (NVML) memory telemetry. These workers report simulated or unknown figures and are never considered: {{workers}}."
    }
  },
  "off": {
    "title": "Rebalancing is off",
    "body": "GPU memory pressure is not tracked. Choose Advisory to review recommended moves before they happen, or Automatic to let the control plane move models by itself."
  },
  "signal": { "device-memory": "GPU memory", "kv-pool": "KV cache pool" },
  "devices": {
    "title": "Devices under pressure",
    "tableLabel": "Devices under pressure",
    "columns": {
      "worker": "Worker",
      "device": "GPU",
      "signal": "Signal",
      "usage": "Used / total",
      "since": "Since",
      "remedy": "Remedy"
    },
    "gpu": "GPU {{index}}",
    "usage": "{{used}} / {{total}} ({{percent}})",
    "usageAria": "Memory use of GPU {{index}} on {{workerId}}",
    "remedy": {
      "pending": "Pending",
      "recommended": "Recommended",
      "moving": "Moving",
      "dismissed": "Dismissed",
      "no-target": "No target"
    },
    "noTargetHelp": "No other GPU can take a model from this device right now. Nothing will be moved until capacity frees up.",
    "empty": {
      "title": "No GPU is under memory pressure",
      "body": "A GPU appears here when its measured memory use stays above the threshold."
    }
  },
  "recommendations": {
    "title": "Recommendations",
    "tableLabel": "Rebalancing recommendations",
    "columns": {
      "status": "Status",
      "model": "Model",
      "move": "Move",
      "reason": "Reason",
      "footprint": "Footprint",
      "created": "Created",
      "initiatedBy": "Initiated by",
      "actions": "Actions"
    },
    "status": {
      "PROPOSED": "Proposed",
      "APPLYING": "Applying",
      "APPLIED": "Applied",
      "FAILED": "Failed",
      "DISMISSED": "Dismissed",
      "EXPIRED": "Expired"
    },
    "gpu": "GPU {{index}}",
    "gpus_one": "GPU {{indices}}",
    "gpus_other": "GPUs {{indices}}",
    "to": "to",
    "reason": "{{signal}} at {{percent}} ({{used}} of {{total}}); threshold {{threshold}}%, target {{target}}%",
    "sufficient": "Expected to relieve the device",
    "partial": "Partial relief",
    "initiatedBySystem": "Automatic (control plane)",
    "failureReason": "Reason: {{reason}}",
    "apply": "Apply",
    "dismiss": "Dismiss",
    "applyAria": "Apply recommendation for {{modelName}}",
    "dismissAria": "Dismiss recommendation for {{modelName}}",
    "applyFailed": "The recommendation for {{modelName}} was not applied",
    "dismissFailed": "The recommendation for {{modelName}} was not dismissed",
    "empty": {
      "title": "No recommendations yet",
      "body": "Recommended and executed moves appear here, with their history."
    }
  },
  "applyModal": {
    "title": "Apply recommendation",
    "description": "Move instance {{instanceId}} of {{modelName}} from {{from}} to {{to}}.",
    "explain": "A replacement instance starts on the target first; traffic moves once it is active, then the source instance is removed. If the move fails, the source keeps serving.",
    "submit": "Move instance"
  },
  "errors": {
    "loadFailed": "Rebalancing status could not be loaded",
    "databaseUnavailable": "The settings database is unreachable. The rebalancing mode cannot be read or changed until it is back.",
    "conflict": {
      "recommendation-not-proposed": "This recommendation is no longer proposed: it was applied, dismissed or expired in the meantime.",
      "move-in-progress": "Another move of this model is already running.",
      "delete-in-progress": "This model is being deleted.",
      "configuration-update-in-progress": "This model's configuration is being updated.",
      "stop-in-progress": "This model is being stopped.",
      "instance-operation-in-progress": "An operation on one of this model's instances is running.",
      "operation-in-progress": "Another operation on this model is running.",
      "move-ownership-lost": "The move was taken over by another control-plane replica.",
      "deployment-cancelled": "The replacement deployment was cancelled.",
      "unknown": "The recommendation cannot be applied right now."
    },
    "notFound": "This recommendation, its model or its target worker no longer exists.",
    "notLeader": "No control-plane leader is available right now. Try again in a moment.",
    "placementFailed": "The target GPU can no longer fit this model without evicting another; the recommendation stays proposed.",
    "invalidTarget": "The move target is no longer valid: {{message}}",
    "forbidden": "Read-only users cannot perform this action.",
    "generic": "{{message}}"
  }
}
```

(`common:actions.cancel` and `common:auth.readOnlyAction` are reused, not duplicated.)

### e2e (`dashboard/e2e/`)

#### 1.13 `dashboard/e2e/mocks/control-plane.ts` — modify

- `MockClusterMemory.workers[]` gains `memorySource?: 'nvml' | 'simulated';`.
- Types: `export type MockRebalancingStatus = ControlPlaneComponents['schemas']['RebalancingStatus']; export type MockRebalanceRecommendation = ControlPlaneComponents['schemas']['RebalanceRecommendation'];`
- `MockState` gains `rebalancing: MockRebalancingStatus; rebalancingFailNext: { status: number; body: unknown } | null;`. Default (in `defaultState()`):
  `{ settings: { mode: RebalancingMode.off, source: RebalancingSettingsSource.default }, policy: RebalancingStatusPolicy.pressure_relief, thresholds: { memoryThresholdPercent: 80, memoryReleaseTargetPercent: 70, poolThresholdPercent: 80, poolReleaseTargetPercent: 70, debounceTicks: 3 }, breaker: { open: false, consecutiveFailures: 0 }, pressuredDevices: [], recommendations: [] }` (runtime enums imported from `@sardeenz/types`, like the existing `WeightsPlacementState` import).
- Routes in `registerRoutes()` after the weights placements block (exemplar `:581–608`):
  - `GET /api/v1/rebalancing` → `reply.send(this.state.rebalancing)`.
  - `PUT /api/v1/rebalancing/mode` → bad/missing `mode` (not in `Object.values(RebalancingMode)`) → 400 `{ error: 'invalid mode', code: 'INVALID_REQUEST' }`; else `settings = { mode, source: stored, updatedAt: now, updatedBy: (req.headers['x-sardeenz-actor'] as string | undefined) ?? 'service' }`, reply 200 with it.
  - `POST /api/v1/rebalancing/recommendations/:id/apply` → if `rebalancingFailNext` set: send it once and clear; unknown id → 404 `{ error, code: 'REBALANCE_RECOMMENDATION_NOT_FOUND' }`; status ≠ PROPOSED → 409 `{ error, code: 'INVALID_STATE', details: { reason: 'recommendation-not-proposed' } }`; else `status = APPLYING, initiatedBy = header ?? 'service', updatedAt = now`, matching pressured device (`recommendationId === id`) remedy → `moving`; reply **202** with the record.
  - `…/dismiss` → same 404/409 checks; `status = DISMISSED`, device remedy → `dismissed`; reply 200.
- Helpers: `setRebalancing(status: Partial<MockRebalancingStatus>): void` (shallow-merge into state), `setRecommendationStatus(id: string, status: RebalanceRecommendationStatus, extra?: Partial<MockRebalanceRecommendation>): void`, `failNextRebalancingAction(status: number, body: unknown): void`, `getRebalancing(): Readonly<MockRebalancingStatus>`.

#### 1.14 `dashboard/e2e/rebalancing.spec.ts` — create

Exemplar: `e2e/weights-placement.spec.ts` (fixtures `page, bffPort, mockControlPlane, testRedis`; events via `testRedis.publishClusterEvent`). UUIDs fixed, e.g. `11111111-1111-4111-8111-111111111111`. Cases in §4.

#### 1.15 `dashboard/e2e/navigation.spec.ts`, `dashboard/e2e/accessibility.spec.ts` — modify

- navigation: add `await expect(page.locator('nav').getByText('Rebalancing')).toBeVisible();` to "sidebar shows all primary navigation items" and a test "navigates to rebalancing page via sidebar" (copy of the weights one at `:65`, asserts heading `Rebalancing`).
- accessibility: "Rebalancing (/rebalancing) has no accessibility violations" — seed advisory mode, one pressured device, one PROPOSED recommendation, one APPLIED; wait for `getByRole('grid', { name: 'Rebalancing recommendations' })`; `runA11yCheck(page)` (copy of `:324–337`).

### Docs / changelog

- `CHANGELOG.md` — top of `[Unreleased] → ### Added`: "**Dashboard Rebalancing page (M29, #422).**" — BFF `GET /api/rebalancing` (admin-readonly), `PUT /api/rebalancing/mode` and `POST /api/rebalancing/recommendations/:id/{apply,dismiss}` (admin; mode and UUID validated in the BFF, upstream status/`details.reason` passed through, actor only from the verified session); `/rebalancing` page in the Fleet nav with the Off/Advisory/Automatic switch (confirmation for Automatic), read-only thresholds, breaker alert, devices under pressure, recommendations with Apply/Dismiss and history, non-NVML notice; refetch on `REBALANCE_STATE_CHANGED`; new `rebalancing` i18n namespace. Apply/dismiss and live episode data depend on #421.
- `docs/development/i18n.md` — namespace table row `| \`rebalancing\` | \`rebalancing.json\` | Rebalancing page — mode switch, devices under pressure, recommendations |`.
- `docs/development/accessibility-audit.md` — coverage list: `- Rebalancing (\`/rebalancing\`)`.

---

## 2. Exemplar anchors

| New thing                         | Copy the shape of                                                                                  |
| --------------------------------- | -------------------------------------------------------------------------------------------------- |
| BFF client methods                | `server/clients/control-plane.ts:585–597` (`moveInstance`), `:621–629`                             |
| BFF route file                    | `server/routes/weights.ts:1–120`; role split `server/routes/models.ts:8–30,283–300`                |
| BFF route test                    | `server/__tests__/routes/weights.test.ts:1–140` (mockConfig, `buildApp`, `tokenFor`)               |
| Actor forwarding test             | `server/__tests__/routes/audit-actor.test.ts:44–166` (real client + stubbed fetch)                 |
| Client test                       | `server/__tests__/clients/control-plane.test.ts:177–192` (`moveInstance`), `:407–437` (retry)      |
| SPA API group                     | `src/api/client.ts:430–453` (`weights`)                                                            |
| Hook                              | `src/hooks/useModels.ts:17–36`, `src/hooks/useWeightsPlacements.ts:36–55`                          |
| Page shell                        | `src/pages/Weights/WeightsPage.tsx:187–296`                                                        |
| Table + admin row buttons + Label | `src/pages/Weights/WeightsPlacements.tsx:26–150`                                                   |
| Confirm modal                     | `src/pages/Models/ModelList.tsx:934–952`; wording `components/MoveModelModal.tsx`                  |
| ToggleGroup                       | `src/components/ModelsPlacementPanel.tsx:1271–1294`, `components/AppLayout.tsx:90`                 |
| Meter                             | `src/pages/Workers/WorkerDetail.tsx:91–104`                                                        |
| Colour helpers                    | `src/utils/state-colors.ts:3–25`                                                                   |
| Page component test               | `src/__tests__/pages/WeightsPlacement.test.tsx:1–110` (real hooks, mocked `api`, mocked `useAuth`) |
| Util test                         | `src/__tests__/utils/move.test.ts`                                                                 |
| e2e                               | `e2e/weights-placement.spec.ts:57–140`; mock routes `e2e/mocks/control-plane.ts:581–608`           |

## 3. Contracts and principles that apply

- **ADR-005 contract flow**: all API types from `@sardeenz/types` (`ControlPlaneComponents['schemas'][…]` +
  runtime enums); nothing redeclared; no spec change.
- **Keep the BFF thin** (`dashboard/AGENTS.md`): validation only (mode enum, UUID); no business logic, no
  Redis fallback for this surface; status/body pass-through.
- **Actor attribution (#335/ADR-035, #417 security review)**: `X-Sardeenz-Actor` only from the verified
  session through the existing ALS path; never from a client header; GET sends none. PUT `admin`, GET
  `admin-readonly`, apply/dismiss `admin`.
- **ADR-037**: apply/dismiss are leader-gated upstream; the shared `request()` retries `503 NOT_LEADER`
  (+502/504/transport) only; `503 DATABASE_ERROR` and `PLACEMENT_FAILED` are returned as-is; a 503 on PUT
  means **nothing was stored** and the UI says so.
- **Control plane owns VRAM/lifecycle; measured-only VRAM**: the page displays control-plane figures
  verbatim (used/total of the episode's signal, runner-scope `footprintBytes`); nothing computed beyond a
  display percentage; nothing labelled "reserved"; unmeasured (`memorySource !== 'nvml'`, absent =
  unknown) workers flagged as not monitored.
- **SSE**: `REBALANCE_STATE_CHANGED` is a change signal; consumers refetch `GET` (contract `:2693–2699`).
- PatternFly 6 only (`pf-v6-` classes, `--pf-t--` tokens, no hex); every string via `rebalancing`
  namespace; status never by colour alone (text labels); tables `aria-label`; toggle group `aria-label`.
- No configurable values are introduced (no env vars, no `.env.example` change).

## 4. Test plan

**`dashboard/server/__tests__/routes/rebalancing.test.ts`** (create; harness from `weights.test.ts`, `simpleConfig`, mocked client fns `getRebalancing/setRebalancingMode/applyRecommendation/dismissRecommendation`):

- `GET is open to admin-readonly and passes the status through` (200, body equal)
- `GET without a token is 401` (no upstream call)
- `PUT mode is 403 for admin-readonly` (no upstream call)
- `apply and dismiss are 403 for admin-readonly` (both, no upstream calls)
- `PUT mode forwards only the mode for an admin` (`setRebalancingMode` called with `'advisory'` for payload `{ mode: 'advisory', extra: 1 }`; 200)
- `PUT mode rejects a missing or unknown mode with 400 INVALID_REQUEST` (`{}`, `{ mode: 'on' }`, `{ mode: 3 }`; no upstream call)
- `apply/dismiss reject a non-UUID id with 400 INVALID_REQUEST` (`not-a-uuid`; no upstream call)
- `apply passes 202 through`
- pass-through: `PUT 503 DATABASE_ERROR`, `PUT 400 INVALID_REQUEST` (from upstream), `apply 409 with details.reason move-in-progress`, `dismiss 409 recommendation-not-proposed`, `apply 404 REBALANCE_RECOMMENDATION_NOT_FOUND`, `apply 503 NOT_LEADER` — status and JSON body unchanged
- `a client transport failure is 502 UPSTREAM_ERROR` (client fn rejects `BffError.upstreamError`)

**`dashboard/server/__tests__/routes/audit-actor.test.ts`** (modify; new `describe('rebalancing routes actor forwarding')` with `registerRebalancingRoutes` + real `ControlPlaneClient`):

- `PUT mode carries the logged-in user, not a browser-supplied x-sardeenz-actor` (inject header `x-sardeenz-actor: system:rebalancer`; forwarded `X-Sardeenz-Actor === 'alice'`, roles `admin`)
- `apply carries the logged-in user`
- `GET sends no actor header but a request id`
- `AUTH_MODE=none sends no actor on PUT`

**`dashboard/server/__tests__/clients/control-plane.test.ts`** (modify):

- `getRebalancing GETs /api/v1/rebalancing`
- `setRebalancingMode PUTs { mode } with a JSON content type`
- `applyRecommendation/dismissRecommendation POST the encoded path with no body or content type`
- `setRebalancingMode returns 503 DATABASE_ERROR without retrying` (fetch called once)
- `applyRecommendation retries 503 NOT_LEADER` (NOT_LEADER then 202 → 202, two calls; `ZERO_DELAYS`)

**`dashboard/server/__tests__/routes/events.test.ts`** (modify, in `cluster-events channel passthrough`):

- `REBALANCE_STATE_CHANGED events survive the relay unchanged` (`ClusterEventType.REBALANCE_STATE_CHANGED`, `data: { reason: 'episode-opened', workerId, deviceIndex }`, JSON round-trip equal)

**`dashboard/src/__tests__/utils/rebalancing.test.ts`** (create):

- `orderRecommendations puts PROPOSED/APPLYING first and keeps server order within groups`
- `usedPercent` (normal, total 0 → 0, used > total → 100)
- `unmeasuredWorkerIds` (nvml excluded; simulated and absent included; undefined memory → [])
- `recommendationErrorMessage` per branch: 409 each known reason (both enums), 409 unknown/missing reason, 404, 503 NOT_LEADER, 503 PLACEMENT_FAILED, 400 with message, 403, plain Error
- `getRecommendationStatusColor` / `getRemedyColor` cover every enum value (in `src/__tests__/utils/` same file)

**`dashboard/src/__tests__/pages/Rebalancing.test.tsx`** (create; real hooks, `vi.mock('../../api/client')` with `api.rebalancing.{get,setMode,apply,dismiss}` and `api.cluster.getMemory`, `vi.mock` `useAuth`; render inside `MemoryRouter` + `QueryClientProvider`; real i18n):

- `admin-readonly sees the switch disabled and no Apply/Dismiss buttons` (all three toggle buttons `toBeDisabled()`, PROPOSED row present, `queryByRole('button', { name: /Apply recommendation/ })` null)
- `switching to Advisory applies directly` (`setMode('advisory')`, no dialog)
- `switching to Automatic asks for confirmation first` (dialog text from `mode.confirm.body`; `setMode` not called; confirm → called with `'automatic'`; cancel path → not called)
- `a 503 DATABASE_ERROR on the switch says the mode was not stored`
- `shows "last changed by" only for a stored setting` (stored → text with actor; default → `sourceDefault`)
- `shows the read-only thresholds`
- `shows the breaker alert when open` (count + time text, "applied manually")
- `renders every remedy label, with help text for no-target` (5 devices)
- `Apply confirms then calls api.rebalancing.apply` (`applyModal.description` contains model + instance id)
- `a 409 on apply shows an inline human-readable message and refetches` (`ApiError(409, …, 'INVALID_STATE', { reason: 'move-in-progress' })` → "Another move of this model is already running."; `api.rebalancing.get` called again)
- `Dismiss calls api.rebalancing.dismiss and the row loses its actions after refetch`
- `off mode shows the explanatory empty state`; `on with nothing pressured shows "No GPU is under memory pressure"`
- `shows the unmonitored-GPU notice only when a worker is not nvml` (nvml-only → absent; one `simulated` → present with id; one absent `memorySource` → present)
- `a GET 503 DATABASE_ERROR shows the database-unavailable alert`

**`dashboard/src/__tests__/hooks/useRebalancing.test.tsx`** (create; SSE-triggered refetch):

- Stub `EventSource` globally with the `MockEventSource` shape from `__tests__/hooks/useEventStream.test.ts:25–49` (`vi.stubGlobal`), render a harness component that calls `useEventStreamConnection()` and `useRebalancing()` inside a `QueryClientProvider`; after the first `api.rebalancing.get` resolves, `triggerMessage({ type: 'REBALANCE_STATE_CHANGED', timestamp, data: { reason: 'recommendation-updated', recommendationId } })` → `api.rebalancing.get` called a second time (`waitFor`). Second case: an unrelated `CATALOG_REFRESHED` does not refetch it.

**`dashboard/e2e/rebalancing.spec.ts`** (create; `AUTH_MODE=none` ⇒ admin; read-only is covered by the unit suites above):

- `switches to Advisory directly, to Automatic only after confirmation, and the mode survives a reload` (assert `aria-pressed` on Automatic; "Last changed by service"; `page.reload()` keeps it)
- `applies a proposed recommendation and follows it to Applied` (Apply → dialog → Move instance → "Applying"; then `setRecommendationStatus(id, APPLIED)` + `publishClusterEvent({ type: 'REBALANCE_STATE_CHANGED', timestamp, data: { reason: 'recommendation-updated', recommendationId: id } })` → "Applied" within 5 s; actions gone)
- `a 409 on apply is shown inline and the list refetches` (`failNextRebalancingAction(409, { error, code: 'INVALID_STATE', details: { reason: 'move-in-progress' } })`)
- `dismissing removes the row's actions` (→ "Dismissed", no Apply button)
- `shows the breaker alert, devices under pressure and the unmonitored-GPU notice` (breaker open, a `no-target` device, `setClusterMemory` with one `memorySource: 'simulated'` worker)
- If Valkey (`127.0.0.1:6379`) is absent the e2e suite cannot run locally — say so in the report; CI runs it.

## 5. Non-goals (must NOT change)

- `control-plane/**`, `packages/contracts/**`, `packages/types/**`, `proxy/**`, `runners/**`, `deployment/**`.
- `dashboard/src/pages/Models/*` and `dashboard/src/locales/en/models.json` (#418). Do **not** touch
  `components/MoveModelModal.tsx` (wording is copied, not refactored).
- `dashboard/server/routes/events.ts`, `plugins/auth.ts` (`SSE_TOKEN_PATHS`), `request-context.ts`,
  `errors.ts`, `clients/redis.ts`, `routes/cluster.ts` (memorySource already relayed by #419).
- No new npm dependency; no chart library (PF `Progress` only); no Redis fallback for rebalancing.
- No `.env.example`/env var changes. `dashboard/AGENTS.md` layout table and other AGENTS.md/status docs
  are #423's (report the `src/pages/` row needs "Rebalancing" as a follow-up).

## 6. Self-check (from the worktree root; heavy commands under the CPU lock)

`flock -w 1800 -v /workspace/logs/cpu.lock nice -n 15 <command>` — read
`docs/development/parallel-sessions.md` first; absolute `/workspace/logs/` paths only.

| Command                                                                                                                                                                                                                | Covers                                                                                             |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `npm run test -w @sardeenz/dashboard -- server/__tests__/routes/rebalancing.test.ts server/__tests__/routes/audit-actor.test.ts server/__tests__/clients/control-plane.test.ts server/__tests__/routes/events.test.ts` | BFF 403 for read-only, validation, pass-through, actor, retry                                      |
| `npm run test -w @sardeenz/dashboard -- src/__tests__/utils/rebalancing.test.ts src/__tests__/pages/Rebalancing.test.tsx src/__tests__/hooks/useRebalancing.test.tsx`                                                  | UI disabled for read-only, Automatic confirmation, 409 inline, remedies, empty states, SSE refetch |
| `make typecheck` (= `npx tsc --build` + `npm run typecheck:e2e -w @sardeenz/dashboard` + cargo check)                                                                                                                  | types from contract, mock/spec typing                                                              |
| `make lint` (ESLint; `lint-specs` runs but no spec changed) and `npx prettier --check dashboard CHANGELOG.md docs/development`                                                                                         | lint/format gate                                                                                   |
| `make test` (full `npm test`)                                                                                                                                                                                          | "`make lint typecheck test` green"                                                                 |
| `npm run test:e2e -w @sardeenz/dashboard -- rebalancing.spec.ts navigation.spec.ts accessibility.spec.ts` (needs Valkey)                                                                                               | mode survives refresh; APPLYING → APPLIED via events; dismiss removes actions; axe clean           |
| `grep -nE '>[A-Za-z][^<{]*<' dashboard/src/pages/Rebalancing/*.tsx` → review every hit (only the `—` placeholder is allowed literal text)                                                                              | no hard-coded user-facing string                                                                   |
| `git diff --stat milestone-M29...HEAD -- control-plane packages proxy dashboard/src/pages/Models dashboard/src/locales/en/models.json` → empty                                                                         | non-goals respected                                                                                |
| `CHANGELOG.md` entry present                                                                                                                                                                                           | acceptance                                                                                         |

Acceptance mapping: read-only can change nothing → BFF route tests (403 ×3) + page test (disabled/hidden);
mode updates without reload and survives refresh + Automatic confirmation → page tests + e2e case 1;
APPLYING then APPLIED/FAILED as events arrive, dismiss removes actions → hook SSE test + e2e cases 2 and 4;
no hard-coded strings / gates green / CHANGELOG → last rows. Final end-to-end verification against the
real routes needs #421 (apply/dismiss, live episodes, recommendations).
