import {
  Alert,
  Card,
  CardBody,
  CardTitle,
  Content,
  Flex,
  FlexItem,
  Gallery,
  Label,
  PageSection,
  Progress,
  Spinner,
  Title,
} from '@patternfly/react-core';
import { ChartDonut } from '@patternfly/react-charts/victory';
import { chart_color_blue_300 } from '@patternfly/react-tokens/dist/esm/chart_color_blue_300';
import { chart_color_black_200 } from '@patternfly/react-tokens/dist/esm/chart_color_black_200';
import {
  CubesIcon,
  ExclamationTriangleIcon,
  MemoryIcon,
  ServerIcon,
} from '@patternfly/react-icons';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate } from 'react-router-dom';
import { ModelLifecycleState, type ControlPlaneComponents } from '@sardeenz/types';
import { useClusterStatus } from '../../hooks/useCluster';
import { useEventStreamEvents, useEventStreamStatus } from '../../hooks/useEventStream';
import { StateLabel } from '../../components/StateLabel';
import { ModelsPlacementPanel } from '../../components/ModelsPlacementPanel';
import { InferenceUrlBanner } from '../../components/InferenceUrlBanner';
import { formatBytes, formatRelativeTime } from '../../utils/format';

type ClusterStatus = ControlPlaneComponents['schemas']['ClusterStatus'];

/** Whole-card link: keep the card look while making the summary a navigation target. */
const CARD_LINK_STYLE = { display: 'block', color: 'inherit', textDecoration: 'none' } as const;
type ClusterEvent = ControlPlaneComponents['schemas']['ClusterEvent'];

// ---------------------------------------------------------------------------
// Summary card: Workers
// ---------------------------------------------------------------------------
function WorkersCard({ status }: { status: ClusterStatus }) {
  const { t } = useTranslation('cluster');
  const online = status.workersOnline ?? 0;
  const total = status.workerCount;
  const color: 'green' | 'red' | 'grey' = total === 0 ? 'grey' : online === total ? 'green' : 'red';

  return (
    <Link to="/workers" style={CARD_LINK_STYLE}>
      <Card isCompact data-testid="summary-card-workers">
        <CardTitle>
          <Flex
            spaceItems={{ default: 'spaceItemsSm' }}
            alignItems={{ default: 'alignItemsCenter' }}
          >
            <FlexItem>
              <ServerIcon style={{ color: 'var(--pf-t--global--text--color--subtle)' }} />
            </FlexItem>
            <FlexItem>{t('overview.cards.workers.title')}</FlexItem>
          </Flex>
        </CardTitle>
        <CardBody>
          <span
            style={{
              fontSize: 'var(--pf-t--global--font--size--2xl)',
              fontWeight: 'var(--pf-t--global--font--weight--bold)',
            }}
          >
            {online}
          </span>
          <span style={{ color: 'var(--pf-t--global--text--color--subtle)' }}> / {total}</span>
          <div style={{ marginTop: 'var(--pf-t--global--spacer--xs)' }}>
            <Label color={color} isCompact>
              {total === 0
                ? t('overview.cards.workers.noWorkers')
                : online === total
                  ? t('overview.cards.workers.allOnline')
                  : t('overview.cards.workers.offline', { count: total - online })}
            </Label>
          </div>
        </CardBody>
      </Card>
    </Link>
  );
}

// ---------------------------------------------------------------------------
// Summary card: Models
// ---------------------------------------------------------------------------
function ModelsCard({ status }: { status: ClusterStatus }) {
  const { t } = useTranslation('cluster');
  const { active = 0, sleeping = 0, total } = status.modelCounts;

  return (
    <Link to="/models" style={CARD_LINK_STYLE}>
      <Card isCompact data-testid="summary-card-models">
        <CardTitle>
          <Flex
            spaceItems={{ default: 'spaceItemsSm' }}
            alignItems={{ default: 'alignItemsCenter' }}
          >
            <FlexItem>
              <CubesIcon style={{ color: 'var(--pf-t--global--text--color--subtle)' }} />
            </FlexItem>
            <FlexItem>{t('overview.cards.models.title')}</FlexItem>
          </Flex>
        </CardTitle>
        <CardBody>
          <span
            style={{
              fontSize: 'var(--pf-t--global--font--size--2xl)',
              fontWeight: 'var(--pf-t--global--font--weight--bold)',
            }}
          >
            {total}
          </span>
          <span style={{ color: 'var(--pf-t--global--text--color--subtle)' }}>
            {t('overview.cards.models.total')}
          </span>
          <div
            style={{
              marginTop: 'var(--pf-t--global--spacer--xs)',
              display: 'flex',
              gap: 'var(--pf-t--global--spacer--xs)',
              flexWrap: 'wrap',
            }}
          >
            <Label color="green" isCompact>
              {t('overview.cards.models.active', { count: active })}
            </Label>
            <Label color="blue" isCompact>
              {t('overview.cards.models.sleeping', { count: sleeping })}
            </Label>
          </div>
        </CardBody>
      </Card>
    </Link>
  );
}

// ---------------------------------------------------------------------------
// Summary card: GPU Memory
// ---------------------------------------------------------------------------
function GpuMemoryCard({ status }: { status: ClusterStatus }) {
  const { t } = useTranslation('cluster');
  // usedBytes IS the NVML measurement now (doctrine: measured memory is the only number) — no
  // more reserved/allocated-estimate branching.
  const { totalBytes, usedBytes } = status.memory;
  const percent = totalBytes > 0 ? Math.min(100, Math.round((usedBytes / totalBytes) * 100)) : 0;

  return (
    <Link to="/workers?tab=placement" style={CARD_LINK_STYLE}>
      <Card isCompact data-testid="summary-card-gpu-memory">
        <CardTitle>
          <Flex
            spaceItems={{ default: 'spaceItemsSm' }}
            alignItems={{ default: 'alignItemsCenter' }}
          >
            <FlexItem>
              <MemoryIcon style={{ color: 'var(--pf-t--global--text--color--subtle)' }} />
            </FlexItem>
            <FlexItem>{t('overview.cards.gpuMemory.title')}</FlexItem>
          </Flex>
        </CardTitle>
        <CardBody>
          <span
            style={{
              fontSize: 'var(--pf-t--global--font--size--2xl)',
              fontWeight: 'var(--pf-t--global--font--weight--bold)',
            }}
          >
            {percent}%
          </span>
          <span style={{ color: 'var(--pf-t--global--text--color--subtle)' }}>
            {t('overview.cards.gpuMemory.used')}
          </span>
          <Progress
            value={percent}
            aria-label={t('overview.cards.gpuMemory.title')}
            style={{ marginTop: 'var(--pf-t--global--spacer--xs)' }}
          />
          <div
            style={{
              marginTop: 'var(--pf-t--global--spacer--xs)',
              fontSize: 'var(--pf-t--global--font--size--sm)',
              color: 'var(--pf-t--global--text--color--subtle)',
            }}
          >
            {[
              t('overview.cards.gpuMemory.usedFragment', { value: formatBytes(usedBytes) }),
              t('overview.cards.gpuMemory.totalFragment', { value: formatBytes(totalBytes) }),
            ].join(' · ')}
          </div>
        </CardBody>
      </Card>
    </Link>
  );
}

// ---------------------------------------------------------------------------
// Summary card: Alerts
// ---------------------------------------------------------------------------
function AlertsCard({ status }: { status: ClusterStatus }) {
  const { t } = useTranslation('cluster');
  const errorModels = status.modelCounts.error ?? 0;
  const offlineWorkers = status.workerCount - (status.workersOnline ?? status.workerCount);
  const total = errorModels + offlineWorkers;
  const color: 'red' | 'green' = total > 0 ? 'red' : 'green';
  const alertsTo =
    errorModels > 0 ? '/models?state=ERROR' : offlineWorkers > 0 ? '/workers' : '/models';

  return (
    <Link to={alertsTo} style={CARD_LINK_STYLE}>
      <Card isCompact data-testid="summary-card-alerts">
        <CardTitle>
          <Flex
            spaceItems={{ default: 'spaceItemsSm' }}
            alignItems={{ default: 'alignItemsCenter' }}
          >
            <FlexItem>
              <ExclamationTriangleIcon
                style={{ color: 'var(--pf-t--global--text--color--subtle)' }}
              />
            </FlexItem>
            <FlexItem>{t('overview.cards.alerts.title')}</FlexItem>
          </Flex>
        </CardTitle>
        <CardBody>
          <span
            style={{
              fontSize: 'var(--pf-t--global--font--size--2xl)',
              fontWeight: 'var(--pf-t--global--font--weight--bold)',
            }}
          >
            {total}
          </span>
          <span style={{ color: 'var(--pf-t--global--text--color--subtle)' }}>
            {total === 1 ? t('overview.cards.alerts.issue') : t('overview.cards.alerts.issues')}
          </span>
          <div
            style={{
              marginTop: 'var(--pf-t--global--spacer--xs)',
              display: 'flex',
              gap: 'var(--pf-t--global--spacer--xs)',
              flexWrap: 'wrap',
            }}
          >
            {errorModels > 0 && (
              <Label color="red" isCompact>
                {t('overview.cards.alerts.modelErrors', { count: errorModels })}
              </Label>
            )}
            {offlineWorkers > 0 && (
              <Label color="red" isCompact>
                {t('overview.cards.alerts.workersOffline', { count: offlineWorkers })}
              </Label>
            )}
            {total === 0 && (
              <Label color={color} isCompact>
                {t('overview.cards.alerts.allClear')}
              </Label>
            )}
          </div>
        </CardBody>
      </Card>
    </Link>
  );
}

// ---------------------------------------------------------------------------
// Row 1: Summary cards gallery
// ---------------------------------------------------------------------------
function SummaryCards({ status }: { status: ClusterStatus }) {
  return (
    <Gallery hasGutter minWidths={{ default: '200px' }}>
      <WorkersCard status={status} />
      <ModelsCard status={status} />
      <GpuMemoryCard status={status} />
      <AlertsCard status={status} />
    </Gallery>
  );
}

// ---------------------------------------------------------------------------
// Row 2: Memory donut chart
// ---------------------------------------------------------------------------
function MemoryDonutChart({ status }: { status: ClusterStatus }) {
  const { t } = useTranslation('cluster');
  const { totalBytes, usedBytes } = status.memory;
  const percent = totalBytes > 0 ? Math.min(100, Math.round((usedBytes / totalBytes) * 100)) : 0;
  const freeBytes = Math.max(0, totalBytes - usedBytes);

  // Chart colors: react-tokens `.var` strings (hex fallback included) — the bare chart custom
  // properties are not defined by base.css, and an undefined var() fills SVG arcs black.
  const segments = [
    { label: t('overview.vramUsage.used'), bytes: usedBytes, color: chart_color_blue_300.var },
    { label: t('overview.vramUsage.free'), bytes: freeBytes, color: chart_color_black_200.var },
  ];

  const colorScale = segments.map((s) => s.color);
  const data = segments.map((s) => ({ x: s.label, y: s.bytes }));
  const primaryLabel = segments[0].label;

  // Stat rows below the donut — mirror the segments shown in the chart, plus Total always.
  const statRows: Array<{ label: string; value: string; bold?: boolean }> = [
    ...segments.map((s) => ({ label: s.label, value: formatBytes(s.bytes) })),
    { label: t('overview.vramUsage.total'), value: formatBytes(totalBytes), bold: true },
  ];

  return (
    <Card>
      <CardTitle>
        <Title headingLevel="h2" size="lg">
          {t('overview.vramUsage.title')}
        </Title>
      </CardTitle>
      <CardBody>
        <div
          style={{ display: 'flex', alignItems: 'center', gap: 'var(--pf-t--global--spacer--xl)' }}
        >
          <div style={{ height: '200px', width: '200px' }}>
            <ChartDonut
              ariaDesc={t('overview.vramUsage.ariaDesc')}
              ariaTitle={t('overview.vramUsage.title')}
              constrainToVisibleArea
              data={data}
              height={200}
              width={200}
              title={`${percent}%`}
              subTitle={primaryLabel.trim()}
              colorScale={colorScale}
            />
          </div>
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 'var(--pf-t--global--spacer--sm)',
            }}
          >
            {statRows.map((row) => (
              <div key={row.label}>
                <div
                  style={{
                    fontSize: 'var(--pf-t--global--font--size--sm)',
                    color: 'var(--pf-t--global--text--color--subtle)',
                  }}
                >
                  {row.label}
                </div>
                <div
                  style={{
                    fontSize: row.bold
                      ? 'var(--pf-t--global--font--size--md)'
                      : 'var(--pf-t--global--font--size--xl)',
                    fontWeight: 'var(--pf-t--global--font--weight--bold)',
                  }}
                >
                  {row.value}
                </div>
              </div>
            ))}
          </div>
        </div>
      </CardBody>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Row 3: Model state breakdown
// ---------------------------------------------------------------------------
const MODEL_STATE_DISPLAY_ORDER: ModelLifecycleState[] = [
  ModelLifecycleState.ACTIVE,
  ModelLifecycleState.SLEEPING,
  ModelLifecycleState.STARTING,
  ModelLifecycleState.PENDING,
  ModelLifecycleState.DRAINING,
  ModelLifecycleState.STOPPING,
  ModelLifecycleState.STOPPED,
  ModelLifecycleState.ERROR,
];

function stateCountFromStatus(status: ClusterStatus, state: ModelLifecycleState): number {
  const mc = status.modelCounts;
  switch (state) {
    case ModelLifecycleState.ACTIVE:
      return mc.active ?? 0;
    case ModelLifecycleState.SLEEPING:
      return mc.sleeping ?? 0;
    case ModelLifecycleState.STARTING:
      return mc.starting ?? 0;
    case ModelLifecycleState.ERROR:
      return mc.error ?? 0;
    // PENDING, DRAINING, STOPPING, STOPPED all roll into "other"
    default:
      return 0;
  }
}

const OTHER_STATES = [
  ModelLifecycleState.PENDING,
  ModelLifecycleState.DRAINING,
  ModelLifecycleState.STOPPING,
  ModelLifecycleState.STOPPED,
];

function ModelStateBreakdown({ status }: { status: ClusterStatus }) {
  const { t } = useTranslation('cluster');
  const navigate = useNavigate();
  const other = status.modelCounts.other ?? 0;

  const stateRowStyle: React.CSSProperties = {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 'var(--pf-t--global--spacer--md)',
    cursor: 'pointer',
    padding: 'var(--pf-t--global--spacer--xs) var(--pf-t--global--spacer--sm)',
    borderRadius: 'var(--pf-t--global--border--radius--small)',
  };

  const handleKeyDown = (e: React.KeyboardEvent, url: string) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      void navigate(url);
    }
  };

  return (
    <Card>
      <CardTitle>
        <Title headingLevel="h2" size="lg">
          {t('overview.modelStateBreakdown.title')}
        </Title>
      </CardTitle>
      <CardBody>
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 'var(--pf-t--global--spacer--sm)',
          }}
        >
          {MODEL_STATE_DISPLAY_ORDER.map((state) => {
            const count = stateCountFromStatus(status, state);
            if (count === 0 && state !== ModelLifecycleState.ACTIVE) return null;
            const url = `/models?state=${state}`;
            return (
              <div
                key={state}
                role="link"
                tabIndex={0}
                onClick={() => void navigate(url)}
                onKeyDown={(e) => handleKeyDown(e, url)}
                style={stateRowStyle}
              >
                <StateLabel state={state} isCompact />
                <span className="pf-v6-screen-reader">
                  {t('overview.modelStateBreakdown.viewModels', { state, count })}
                </span>
                <span
                  style={{
                    fontSize: 'var(--pf-t--global--font--size--lg)',
                    fontWeight: 'var(--pf-t--global--font--weight--bold)',
                    minWidth: '2ch',
                    textAlign: 'right',
                  }}
                >
                  {count}
                </span>
              </div>
            );
          })}
          {other > 0 && (
            <div
              role="link"
              tabIndex={0}
              onClick={() =>
                void navigate(`/models?${OTHER_STATES.map((s) => `state=${s}`).join('&')}`)
              }
              onKeyDown={(e) =>
                handleKeyDown(e, `/models?${OTHER_STATES.map((s) => `state=${s}`).join('&')}`)
              }
              style={stateRowStyle}
            >
              <Label color="grey" isCompact>
                {t('overview.modelStateBreakdown.other')}
              </Label>
              <span className="pf-v6-screen-reader">
                {t('overview.modelStateBreakdown.viewModels', {
                  state: t('overview.modelStateBreakdown.other'),
                  count: other,
                })}
              </span>
              <span
                style={{
                  fontSize: 'var(--pf-t--global--font--size--lg)',
                  fontWeight: 'var(--pf-t--global--font--weight--bold)',
                  minWidth: '2ch',
                  textAlign: 'right',
                }}
              >
                {other}
              </span>
            </div>
          )}
        </div>
      </CardBody>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Event type label color mapping
// ---------------------------------------------------------------------------
function getEventTypeColor(
  type: string,
): 'blue' | 'teal' | 'green' | 'orange' | 'red' | 'purple' | 'grey' | 'yellow' {
  switch (type) {
    case 'MODEL_DEPLOYED':
      return 'green';
    case 'MODEL_REMOVED':
      return 'orange';
    case 'MODEL_STATE_CHANGED':
      return 'blue';
    case 'WORKER_JOINED':
      return 'teal';
    case 'WORKER_LEFT':
      return 'orange';
    case 'WORKER_MEMORY_UPDATED':
      return 'grey';
    case 'EVICTION_TRIGGERED':
      return 'red';
    case 'RUNNER_ORPHANED':
      return 'red';
    case 'PLACEMENT_COMPLETED':
      return 'purple';
    default:
      return 'grey';
  }
}

function formatEventType(type: string): string {
  return type
    .toLowerCase()
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

// ---------------------------------------------------------------------------
// Row 4: Recent events
// ---------------------------------------------------------------------------
function EventEntry({ event }: { event: ClusterEvent }) {
  const color = getEventTypeColor(event.type);
  const description =
    event.message ??
    (event.modelName ? `Model: ${event.modelName}` : null) ??
    (event.workerId ? `Worker: ${event.workerId}` : null) ??
    '—';

  return (
    <li
      style={{
        display: 'flex',
        alignItems: 'flex-start',
        gap: 'var(--pf-t--global--spacer--sm)',
        padding: 'var(--pf-t--global--spacer--xs) 0',
        borderBottom: '1px solid var(--pf-t--global--border--color--default)',
        listStyle: 'none',
      }}
    >
      <span
        style={{
          fontSize: 'var(--pf-t--global--font--size--sm)',
          color: 'var(--pf-t--global--text--color--subtle)',
          flexShrink: 0,
          minWidth: '5ch',
        }}
        title={event.timestamp}
      >
        {formatRelativeTime(event.timestamp)}
      </span>
      <Label color={color} isCompact style={{ flexShrink: 0 }}>
        {formatEventType(event.type)}
      </Label>
      <span
        style={{
          fontSize: 'var(--pf-t--global--font--size--sm)',
          color: 'var(--pf-t--global--text--color--default)',
          wordBreak: 'break-word',
        }}
      >
        {description}
      </span>
    </li>
  );
}

function RecentEvents() {
  const { t } = useTranslation('cluster');
  const connectionStatus = useEventStreamStatus();
  const events = useEventStreamEvents();
  const recent = events.slice(0, 20);

  const connectionColor: 'green' | 'orange' | 'red' =
    connectionStatus === 'connected'
      ? 'green'
      : connectionStatus === 'reconnecting'
        ? 'orange'
        : 'red';

  return (
    <Card>
      <CardTitle>
        <Flex
          spaceItems={{ default: 'spaceItemsSm' }}
          alignItems={{ default: 'alignItemsCenter' }}
          justifyContent={{ default: 'justifyContentSpaceBetween' }}
        >
          <FlexItem>
            <Title headingLevel="h2" size="lg">
              {t('overview.recentEvents.title')}
            </Title>
          </FlexItem>
          <FlexItem>
            <span aria-live="polite">
              <Label color={connectionColor} isCompact>
                {connectionStatus === 'connected'
                  ? t('overview.recentEvents.connectionStatus.live')
                  : connectionStatus === 'reconnecting'
                    ? t('overview.recentEvents.connectionStatus.reconnecting')
                    : t('overview.recentEvents.connectionStatus.degraded')}
              </Label>
            </span>
          </FlexItem>
        </Flex>
      </CardTitle>
      <CardBody>
        {recent.length === 0 ? (
          <div
            style={{
              color: 'var(--pf-t--global--text--color--subtle)',
              fontSize: 'var(--pf-t--global--font--size--sm)',
              textAlign: 'center',
              padding: 'var(--pf-t--global--spacer--lg) 0',
            }}
          >
            {t('overview.recentEvents.noEvents')}
          </div>
        ) : (
          <ul
            aria-live="polite"
            aria-label={t('overview.recentEvents.ariaLabel')}
            style={{ margin: 0, padding: 0 }}
          >
            {recent.map((event, idx) => (
              <EventEntry key={`${event.timestamp}-${event.type}-${idx}`} event={event} />
            ))}
          </ul>
        )}
      </CardBody>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Main page component
// ---------------------------------------------------------------------------
export function ClusterOverview() {
  const { t } = useTranslation('cluster');
  const { t: tCommon } = useTranslation('common');
  const { data: status, isLoading, error } = useClusterStatus();

  if (isLoading) {
    return (
      <PageSection>
        <Flex justifyContent={{ default: 'justifyContentCenter' }}>
          <FlexItem>
            <Spinner size="xl" aria-label={t('overview.loading')} />
          </FlexItem>
        </Flex>
      </PageSection>
    );
  }

  if (error || !status) {
    return (
      <PageSection>
        <Alert variant="danger" title={t('overview.errors.failedToLoad')} isInline>
          <Content>{error instanceof Error ? error.message : tCommon('errors.unexpected')}</Content>
        </Alert>
      </PageSection>
    );
  }

  return (
    <PageSection>
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: 'var(--pf-t--global--spacer--lg)',
        }}
      >
        <Title headingLevel="h1" size="2xl">
          {t('overview.title')}
        </Title>

        {/* Inference URL — visible and copyable without navigation */}
        <InferenceUrlBanner />

        {/* Row 1: Summary cards */}
        <SummaryCards status={status} />

        {/* Rows 2 & 3: Donut chart + Model state breakdown side-by-side */}
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'minmax(0, 2fr) minmax(0, 1fr)',
            gap: 'var(--pf-t--global--spacer--lg)',
            alignItems: 'start',
          }}
        >
          <MemoryDonutChart status={status} />
          <ModelStateBreakdown status={status} />
        </div>

        {/* Row 2.5: Models placement — workers -> GPUs -> placed models (v1 panel port) */}
        {/* Compact by default; the Fleet placement tab is the full view. */}
        <ModelsPlacementPanel defaultView="compact" fullViewTo="/workers?tab=placement" />

        {/* Row 4: Recent events */}
        <RecentEvents />
      </div>
    </PageSection>
  );
}
