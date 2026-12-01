import { useTranslation } from 'react-i18next';
import {
  Alert,
  AlertVariant,
  Button,
  Content,
  EmptyState,
  EmptyStateBody,
  Label,
  Progress,
  ProgressSize,
  Spinner,
  Title,
} from '@patternfly/react-core';
import { Table, Tbody, Td, Th, Thead, Tr } from '@patternfly/react-table';
import { WeightsPlacementState } from '@sardeenz/types';
import type { WeightsPlacementStatus } from '../../api/client';
import { useAuth } from '../../contexts/AuthContext';
import {
  isPlacementActive,
  useCancelWeightsPlacement,
  useWeightsPlacements,
} from '../../hooks/useWeightsPlacements';
import { formatDateTime } from '../../utils/format';

export function WeightsPlacements() {
  const { t } = useTranslation('weights');
  const { t: tCommon } = useTranslation('common');
  const { isAdmin } = useAuth();
  const { data, isPending, isError, error } = useWeightsPlacements();
  const cancel = useCancelWeightsPlacement();
  const rows = data ?? [];

  if (isPending) {
    return <Spinner size="lg" aria-label={t('placement.progressTitle')} />;
  }

  if (isError) {
    return (
      <Alert variant={AlertVariant.danger} isInline title={t('placement.errors.loadFailed')}>
        {error instanceof Error ? error.message : tCommon('errors.unexpected')}
      </Alert>
    );
  }

  if (rows.length === 0) {
    return (
      <EmptyState headingLevel="h2" titleText={t('placement.empty.title')}>
        <EmptyStateBody>{t('placement.empty.body')}</EmptyStateBody>
      </EmptyState>
    );
  }

  return (
    <>
      <Title
        headingLevel="h2"
        size="lg"
        style={{ marginBottom: 'var(--pf-t--global--spacer--sm)' }}
      >
        {t('placement.progressTitle')}
      </Title>
      <Table aria-label={t('placement.progressTitle')} variant="compact">
        <Thead>
          <Tr>
            <Th>{t('placement.table.name')}</Th>
            <Th>{t('placement.table.state')}</Th>
            <Th>{t('placement.table.progress')}</Th>
            <Th>{t('placement.table.started')}</Th>
            {isAdmin && <Th>{t('placement.table.actions')}</Th>}
          </Tr>
        </Thead>
        <Tbody>
          {rows.map((placement) => (
            <Tr key={placement.id}>
              <Td dataLabel={t('placement.table.name')}>
                <code style={{ fontFamily: 'var(--pf-t--global--font--family--mono)' }}>
                  {placement.name}
                </code>
              </Td>
              <Td dataLabel={t('placement.table.state')}>{stateLabel(placement, t)}</Td>
              <Td dataLabel={t('placement.table.progress')}>
                {isPlacementActive(placement.state) ? (
                  <Progress
                    value={placement.percentComplete}
                    size={ProgressSize.sm}
                    title={t(`placement.states.${placement.state}`)}
                    aria-label={t(`placement.states.${placement.state}`)}
                  />
                ) : placement.state === WeightsPlacementState.FAILED && placement.error ? (
                  <Alert variant={AlertVariant.danger} isInline isPlain title={placement.error} />
                ) : (
                  <Content component="small">
                    {t('placement.progress', { percent: placement.percentComplete })}
                  </Content>
                )}
              </Td>
              <Td dataLabel={t('placement.table.started')}>
                {formatDateTime(placement.startedAt)}
              </Td>
              {isAdmin && (
                <Td dataLabel={t('placement.table.actions')} isActionCell>
                  {isPlacementActive(placement.state) && (
                    <Button
                      variant="secondary"
                      size="sm"
                      isDanger
                      isLoading={cancel.isPending && cancel.variables === placement.id}
                      isDisabled={cancel.isPending}
                      onClick={() => cancel.mutate(placement.id)}
                    >
                      {t('placement.cancel')}
                    </Button>
                  )}
                </Td>
              )}
            </Tr>
          ))}
        </Tbody>
      </Table>
    </>
  );
}

function stateLabel(placement: WeightsPlacementStatus, t: (key: string) => string) {
  const text = t(`placement.states.${placement.state}`);
  switch (placement.state) {
    case WeightsPlacementState.PLACED:
      return (
        <Label color="green" isCompact>
          {text}
        </Label>
      );
    case WeightsPlacementState.FAILED:
      return (
        <Label color="red" isCompact>
          {text}
        </Label>
      );
    case WeightsPlacementState.CANCELLED:
      return (
        <Label color="grey" isCompact>
          {text}
        </Label>
      );
    default:
      return (
        <Label color="blue" isCompact>
          {text}
        </Label>
      );
  }
}
