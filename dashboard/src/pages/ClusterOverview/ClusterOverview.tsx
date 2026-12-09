import {
  Alert,
  Card,
  CardBody,
  CardTitle,
  Content,
  Flex,
  FlexItem,
  Grid,
  GridItem,
  Label,
  PageSection,
  Spinner,
  Title,
} from '@patternfly/react-core';
import { ChartDonut } from '@patternfly/react-charts/victory';
import { CubesIcon, ExclamationTriangleIcon, ServerIcon } from '@patternfly/react-icons';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate } from 'react-router-dom';
import {
  ClusterEventType,
  ModelLifecycleState,
  type ControlPlaneComponents,
} from '@sardeenz/types';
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
  // The VRAM Usage card below is the single memory surface — no duplicate GPU Memory tile.
  return (
    <Grid hasGutter>
      <GridItem md={4}>
        <WorkersCard status={status} />
      </GridItem>
      <GridItem md={4}>
        <ModelsCard status={status} />
      </GridItem>
      <GridItem md={4}>
        <AlertsCard status={status} />
      </GridItem>
    </Grid>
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
    { label: t('overview.vramUsage.used'), bytes: usedBytes, color: 'url(#sdz-vram-gradient)' },
    { label: t('overview.vramUsage.free'), bytes: freeBytes, color: 'var(--sdz-donut-track)' },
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
        {/* Paint server for the donut's used arc (cyan → accent), themed via CSS variables. */}
        <svg aria-hidden="true" width="0" height="0" style={{ position: 'absolute' }}>
          <defs>
            <linearGradient id="sdz-vram-gradient" x1="1" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--sdz-donut-start)" />
              <stop offset="100%" stopColor="var(--sdz-donut-end)" />
            </linearGradient>
          </defs>
        </svg>
        <div
          style={{ display: 'flex', alignItems: 'center', gap: 'var(--pf-t--global--spacer--xl)' }}
        >
          <div style={{ height: '180px', width: '180px' }}>
            <ChartDonut
              ariaDesc={t('overview.vramUsage.ariaDesc')}
              ariaTitle={t('overview.vramUsage.title')}
              constrainToVisibleArea
              data={data}
              height={180}
              width={180}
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
        <div
          style={{
            marginTop: 'var(--pf-t--global--spacer--sm)',
            paddingTop: 'var(--pf-t--global--spacer--sm)',
            borderTop: '1px solid var(--pf-t--global--border--color--default)',
          }}
        >
          <div
            style={{
              fontSize: 'var(--pf-t--global--font--size--sm)',
              fontWeight: 'var(--pf-t--global--font--weight--bold)',
              color: 'var(--sdz-text)',
              marginBottom: 'var(--pf-t--global--spacer--xs)',
            }}
          >
            {t('overview.modelStateBreakdown.title')}
          </div>
          <ModelStateRows status={status} />
        </div>
      </CardBody>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Model state rows (embedded in the memory card)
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

function ModelStateRows({ status }: { status: ClusterStatus }) {
  const { t } = useTranslation('cluster');
  const navigate = useNavigate();
  const other = status.modelCounts.other ?? 0;

  const stateRowStyle: React.CSSProperties = {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 'var(--pf-t--global--spacer--md)',
    cursor: 'pointer',
    padding: 'var(--pf-t--global--spacer--sm)',
    borderRadius: 'var(--sdz-radius-control)',
    backgroundColor: 'var(--sdz-surface-inset)',
    boxShadow: 'var(--sdz-shadow-inner)',
  };

  const handleKeyDown = (e: React.KeyboardEvent, url: string) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      void navigate(url);
    }
  };

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 'var(--pf-t--global--spacer--xs)',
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
  const { t } = useTranslation('cluster');
  const color = getEventTypeColor(event.type);
  const hasRefs = Boolean(event.modelName || event.workerId);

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
        {event.message}
        {event.message && hasRefs ? ' · ' : null}
        {event.modelName && (
          <span>
            {t('overview.recentEvents.modelRef')}{' '}
            <Link to={`/models/${encodeURIComponent(event.modelName)}`} className="sdz-model-link">
              {event.modelName}
            </Link>
          </span>
        )}
        {event.modelName && event.workerId ? ' · ' : null}
        {event.workerId && (
          <span>
            {t('overview.recentEvents.workerRef')}{' '}
            <Link to={`/workers/${encodeURIComponent(event.workerId)}`} className="sdz-model-link">
              {event.workerId}
            </Link>
          </span>
        )}
        {!event.message && !hasRefs ? '—' : null}
      </span>
    </li>
  );
}

function RecentEvents() {
  const { t } = useTranslation('cluster');
  const connectionStatus = useEventStreamStatus();
  const events = useEventStreamEvents();
  // WORKER_MEMORY_UPDATED is periodic telemetry (already throttled in the SSE hook) — it would
  // bury every lifecycle event in a steady heartbeat stream, so the feed shows lifecycle only.
  const recent = events
    .filter((event) => event.type !== ClusterEventType.WORKER_MEMORY_UPDATED)
    .slice(0, 20);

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

        {/* Health rail (left) beside the placement canvas (right). Events stay full width:
            a long event list would unbalance either rail. */}
        <Grid hasGutter>
          <GridItem span={12} xl={5}>
            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: 'var(--pf-t--global--spacer--lg)',
              }}
            >
              <SummaryCards status={status} />
              <MemoryDonutChart status={status} />
            </div>
          </GridItem>
          <GridItem span={12} xl={7}>
            <ModelsPlacementPanel fullViewTo="/workers?tab=placement" />
          </GridItem>
        </Grid>

        <RecentEvents />
      </div>
    </PageSection>
  );
}
