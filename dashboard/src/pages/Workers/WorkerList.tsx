import { useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  Alert,
  Button,
  EmptyState,
  EmptyStateActions,
  EmptyStateBody,
  EmptyStateFooter,
  Flex,
  FlexItem,
  Label,
  MenuToggle,
  PageSection,
  Content,
  SearchInput,
  Select,
  SelectOption,
  Spinner,
  Tab,
  Tabs,
  TabTitleText,
  Title,
  Toolbar,
  ToolbarContent,
  ToolbarItem,
  type MenuToggleElement,
} from '@patternfly/react-core';
import { Table, Thead, Tbody, Tr, Th, Td } from '@patternfly/react-table';
import { SearchIcon, ServerIcon } from '@patternfly/react-icons';
import { useTranslation } from 'react-i18next';
import { WorkerStatus, type ControlPlaneComponents } from '@sardeenz/types';
import { useWorkers } from '../../hooks/useWorkers';
import { formatBytes, formatRelativeTime } from '../../utils/format';
import { getWorkerStatusColor } from '../../utils/state-colors';
import { ModelsPlacementPanel } from '../../components/ModelsPlacementPanel';

type WorkerInfo = ControlPlaneComponents['schemas']['WorkerInfo'];

/** Fleet tabs, URL-backed so `/workers?tab=placement` is shareable and survives a refresh. */
type FleetTab = 'workers' | 'placement';

function WorkerStatusLabel({ status }: { status: WorkerStatus }) {
  const { t } = useTranslation('workers');
  const color = getWorkerStatusColor(status);
  return (
    <Label color={color} isCompact>
      {t(`list.filter.status.${status}`)}
    </Label>
  );
}

function WorkerRow({ worker }: { worker: WorkerInfo }) {
  const { t } = useTranslation('workers');
  // memoryUsedBytes IS the NVML measurement now (doctrine: measured memory is the only number,
  // #163) — no more ledger/measured distinction to fall back between.
  const totalUsed = worker.devices.reduce((sum, d) => sum + d.memoryUsedBytes, 0);
  const totalCapacity = worker.devices.reduce((sum, d) => sum + d.memoryTotalBytes, 0);
  const deviceCount = worker.devices.length;

  return (
    <Tr>
      <Td dataLabel={t('list.table.workerId')}>
        <Link to={`/workers/${encodeURIComponent(worker.workerId)}`}>{worker.workerId}</Link>
      </Td>
      <Td dataLabel={t('list.table.status')}>
        <WorkerStatusLabel status={worker.status} />
      </Td>
      <Td dataLabel={t('list.table.devices')}>
        {deviceCount > 0 ? `${deviceCount} GPU${deviceCount !== 1 ? 's' : ''}` : '—'}
      </Td>
      <Td dataLabel={t('list.table.memoryUsed')}>{formatBytes(totalUsed)}</Td>
      <Td dataLabel={t('list.table.memoryTotal')}>{formatBytes(totalCapacity)}</Td>
      <Td dataLabel={t('list.table.models')}>
        {worker.modelCount != null ? worker.modelCount : '—'}
      </Td>
      <Td dataLabel={t('list.table.lastHeartbeat')}>
        {formatRelativeTime(worker.lastHeartbeatAt)}
      </Td>
    </Tr>
  );
}

const STATUS_FILTER_OPTIONS: WorkerStatus[] = [
  WorkerStatus.ONLINE,
  WorkerStatus.DEGRADED,
  WorkerStatus.OFFLINE,
];

type StatusFilter = WorkerStatus | 'all';

/** The Workers tab: the worker table with its loading / error / empty states. */
function WorkerTable() {
  const { t } = useTranslation('workers');
  const { t: tCommon } = useTranslation('common');
  const { data: workers, isLoading, error } = useWorkers();
  const [searchTerm, setSearchTerm] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [statusOpen, setStatusOpen] = useState(false);

  const filteredWorkers = useMemo(() => {
    if (!workers) return [];
    const term = searchTerm.trim().toLowerCase();
    return workers.filter((worker) => {
      if (statusFilter !== 'all' && worker.status !== statusFilter) return false;
      return term === '' || worker.workerId.toLowerCase().includes(term);
    });
  }, [workers, searchTerm, statusFilter]);

  const clearFilters = () => {
    setSearchTerm('');
    setStatusFilter('all');
  };

  if (isLoading) {
    return (
      <Flex justifyContent={{ default: 'justifyContentCenter' }}>
        <FlexItem>
          <Spinner size="xl" aria-label={t('list.title')} />
        </FlexItem>
      </Flex>
    );
  }

  if (error) {
    return (
      <Alert variant="danger" title={t('list.errors.failedToLoad')} isInline>
        <Content>{error instanceof Error ? error.message : tCommon('errors.unexpected')}</Content>
      </Alert>
    );
  }

  if (!workers || workers.length === 0) {
    return (
      <EmptyState headingLevel="h2" icon={ServerIcon} titleText={t('list.empty.title')}>
        <EmptyStateBody>{t('list.empty.body')}</EmptyStateBody>
      </EmptyState>
    );
  }

  return (
    <>
      <Toolbar id="workers-toolbar">
        <ToolbarContent>
          <ToolbarItem>
            <SearchInput
              aria-label={t('list.search.ariaLabel')}
              placeholder={t('list.search.placeholder')}
              value={searchTerm}
              onChange={(_event, value) => setSearchTerm(value)}
              onClear={() => setSearchTerm('')}
            />
          </ToolbarItem>
          <ToolbarItem>
            <Select
              aria-label={t('list.filter.ariaLabel')}
              isOpen={statusOpen}
              onOpenChange={(open) => setStatusOpen(open)}
              selected={statusFilter}
              onSelect={(_event, value) => {
                setStatusFilter(value as StatusFilter);
                setStatusOpen(false);
              }}
              toggle={(toggleRef: React.Ref<MenuToggleElement>) => (
                <MenuToggle
                  ref={toggleRef}
                  onClick={() => setStatusOpen(!statusOpen)}
                  isExpanded={statusOpen}
                  style={{ minWidth: '170px' }}
                >
                  {statusFilter === 'all'
                    ? t('list.filter.allStatuses')
                    : t(`list.filter.status.${statusFilter}`)}
                </MenuToggle>
              )}
            >
              <SelectOption value="all">{t('list.filter.allStatuses')}</SelectOption>
              {STATUS_FILTER_OPTIONS.map((status) => (
                <SelectOption key={status} value={status}>
                  {t(`list.filter.status.${status}`)}
                </SelectOption>
              ))}
            </Select>
          </ToolbarItem>
        </ToolbarContent>
      </Toolbar>

      {filteredWorkers.length === 0 ? (
        <EmptyState headingLevel="h2" icon={SearchIcon} titleText={t('list.emptyFiltered.title')}>
          <EmptyStateBody>{t('list.emptyFiltered.body')}</EmptyStateBody>
          <EmptyStateFooter>
            <EmptyStateActions>
              <Button variant="link" onClick={clearFilters}>
                {tCommon('actions.clearFilters')}
              </Button>
            </EmptyStateActions>
          </EmptyStateFooter>
        </EmptyState>
      ) : (
        <Table aria-label={t('list.title')} variant="compact">
          <Thead>
            <Tr>
              <Th>{t('list.table.workerId')}</Th>
              <Th>{t('list.table.status')}</Th>
              <Th>{t('list.table.devices')}</Th>
              <Th>{t('list.table.memoryUsed')}</Th>
              <Th>{t('list.table.memoryTotal')}</Th>
              <Th>{t('list.table.models')}</Th>
              <Th>{t('list.table.lastHeartbeat')}</Th>
            </Tr>
          </Thead>
          <Tbody>
            {filteredWorkers.map((worker) => (
              <WorkerRow key={worker.workerId} worker={worker} />
            ))}
          </Tbody>
        </Table>
      )}
    </>
  );
}

/**
 * Fleet page: the worker table and the measured GPU placement view as URL-backed tabs, so
 * "which model runs on which GPU" lives one click from the worker that owns it. `/gpu-memory`
 * redirects here (tab=placement) for old links.
 */
export function WorkersPage() {
  const { t } = useTranslation('workers');
  const [searchParams, setSearchParams] = useSearchParams();
  const activeKey: FleetTab = searchParams.get('tab') === 'placement' ? 'placement' : 'workers';

  return (
    <PageSection>
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: 'var(--pf-t--global--spacer--lg)',
        }}
      >
        <Content>
          <Title headingLevel="h1" size="2xl">
            {t('fleet.title')}
          </Title>
        </Content>

        <Tabs
          activeKey={activeKey}
          onSelect={(_event, key) => {
            // Push rather than replace so browser Back returns to the previous tab.
            if (key === activeKey) return;
            setSearchParams(key === 'placement' ? { tab: 'placement' } : {});
          }}
        >
          {/* Children mount only for the active tab: the placement panel owns a 5 s poll and
              must not run while the worker table is showing. The panels stay in the DOM as empty
              tabpanels so each tab's aria-controls still resolves. */}
          <Tab eventKey="workers" title={<TabTitleText>{t('fleet.tabs.workers')}</TabTitleText>}>
            {activeKey === 'workers' ? <WorkerTable /> : null}
          </Tab>
          <Tab
            eventKey="placement"
            title={<TabTitleText>{t('fleet.tabs.placement')}</TabTitleText>}
          >
            {activeKey === 'placement' ? <ModelsPlacementPanel /> : null}
          </Tab>
        </Tabs>
      </div>
    </PageSection>
  );
}
