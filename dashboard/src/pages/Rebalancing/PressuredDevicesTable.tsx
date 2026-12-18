import { useTranslation } from 'react-i18next';
import {
  Content,
  EmptyState,
  EmptyStateBody,
  Label,
  Progress,
  ProgressMeasureLocation,
  ProgressSize,
  Title,
} from '@patternfly/react-core';
import { Table, Tbody, Td, Th, Thead, Tr } from '@patternfly/react-table';
import { Link } from 'react-router-dom';
import { PressuredDeviceRemedy } from '@sardeenz/types';
import type { PressuredDevice } from '../../api/client';
import { formatBytes, formatDateTime, formatPercentage } from '../../utils/format';
import { usedPercent } from '../../utils/rebalancing';
import { getRemedyColor } from '../../utils/state-colors';

export function PressuredDevicesTable({ devices }: { devices: PressuredDevice[] }) {
  const { t } = useTranslation('rebalancing');

  return (
    <>
      <Title
        headingLevel="h2"
        size="lg"
        style={{ marginBottom: 'var(--pf-t--global--spacer--sm)' }}
      >
        {t('devices.title')}
      </Title>
      {devices.length === 0 ? (
        <EmptyState headingLevel="h3" titleText={t('devices.empty.title')}>
          <EmptyStateBody>{t('devices.empty.body')}</EmptyStateBody>
        </EmptyState>
      ) : (
        <div style={{ overflowX: 'auto' }}>
          <Table aria-label={t('devices.tableLabel')} variant="compact">
            <Thead>
              <Tr>
                <Th modifier="nowrap">{t('devices.columns.worker')}</Th>
                <Th modifier="nowrap">{t('devices.columns.device')}</Th>
                <Th>{t('devices.columns.signal')}</Th>
                <Th>{t('devices.columns.usage')}</Th>
                <Th modifier="nowrap">{t('devices.columns.since')}</Th>
                <Th>{t('devices.columns.remedy')}</Th>
              </Tr>
            </Thead>
            <Tbody>
              {devices.map((d) => (
                <Tr key={`${d.workerId}:${d.deviceIndex}`}>
                  <Td dataLabel={t('devices.columns.worker')} modifier="nowrap">
                    <Link to={`/workers/${encodeURIComponent(d.workerId)}`}>{d.workerId}</Link>
                  </Td>
                  <Td dataLabel={t('devices.columns.device')} modifier="nowrap">
                    {t('devices.gpu', { index: d.deviceIndex })}
                  </Td>
                  <Td dataLabel={t('devices.columns.signal')}>{t(`signal.${d.signal}`)}</Td>
                  <Td dataLabel={t('devices.columns.usage')}>
                    <Progress
                      value={usedPercent(d.usedBytes, d.totalBytes)}
                      size={ProgressSize.sm}
                      measureLocation={ProgressMeasureLocation.none}
                      aria-label={t('devices.usageAria', {
                        index: d.deviceIndex,
                        workerId: d.workerId,
                      })}
                    />
                    <Content component="small">
                      {t('devices.usage', {
                        used: formatBytes(d.usedBytes),
                        total: formatBytes(d.totalBytes),
                        percent: formatPercentage(d.usedBytes, d.totalBytes),
                      })}
                    </Content>
                  </Td>
                  <Td dataLabel={t('devices.columns.since')} modifier="nowrap">
                    {formatDateTime(d.since)}
                  </Td>
                  <Td dataLabel={t('devices.columns.remedy')}>
                    <Label color={getRemedyColor(d.remedy)} isCompact>
                      {t(`devices.remedy.${d.remedy}`)}
                    </Label>
                    {d.remedy === PressuredDeviceRemedy.no_target && (
                      <div>
                        <Content component="small">{t('devices.noTargetHelp')}</Content>
                      </div>
                    )}
                  </Td>
                </Tr>
              ))}
            </Tbody>
          </Table>
        </div>
      )}
    </>
  );
}
