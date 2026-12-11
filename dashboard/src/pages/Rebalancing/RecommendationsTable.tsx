import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Alert,
  AlertActionCloseButton,
  Button,
  Content,
  EmptyState,
  EmptyStateBody,
  Label,
  Spinner,
  Title,
} from '@patternfly/react-core';
import { Table, Tbody, Td, Th, Thead, Tr } from '@patternfly/react-table';
import { ArrowRightIcon } from '@patternfly/react-icons';
import { Link } from 'react-router-dom';
import { RebalanceRecommendationStatus } from '@sardeenz/types';
import { ApiError, type RebalanceRecommendation } from '../../api/client';
import { useApplyRecommendation, useDismissRecommendation } from '../../hooks/useRebalancing';
import { formatBytes, formatDateTime, formatPercentage } from '../../utils/format';
import {
  SYSTEM_REBALANCER_ACTOR,
  orderRecommendations,
  recommendationErrorMessage,
} from '../../utils/rebalancing';
import { getRecommendationStatusColor } from '../../utils/state-colors';
import { ApplyRecommendationModal } from './ApplyRecommendationModal';

interface ActionError {
  modelName: string;
  kind: 'apply' | 'dismiss';
  message: string;
  variant: 'warning' | 'danger';
}

export function RecommendationsTable({
  records,
  isAdmin,
}: {
  records: RebalanceRecommendation[];
  isAdmin: boolean;
}) {
  const { t } = useTranslation('rebalancing');
  const apply = useApplyRecommendation();
  const dismiss = useDismissRecommendation();
  const [applyTargetId, setApplyTargetId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<ActionError | null>(null);

  const showError = (kind: 'apply' | 'dismiss', record: RebalanceRecommendation, err: unknown) => {
    const { key, values } = recommendationErrorMessage(err);
    setActionError({
      modelName: record.modelName,
      kind,
      message: t(key, values),
      variant: err instanceof ApiError && err.status === 409 ? 'warning' : 'danger',
    });
  };

  // Derived from the live records so the dialog closes when the record settled elsewhere.
  const found = applyTargetId ? records.find((r) => r.id === applyTargetId) : undefined;
  const applyTarget =
    found && found.status === RebalanceRecommendationStatus.PROPOSED ? found : null;

  const busy = apply.isPending || dismiss.isPending;

  return (
    <>
      <Title
        headingLevel="h2"
        size="lg"
        style={{ marginBottom: 'var(--pf-t--global--spacer--sm)' }}
      >
        {t('recommendations.title')}
      </Title>

      {actionError && (
        <Alert
          variant={actionError.variant}
          isInline
          title={t(
            actionError.kind === 'apply'
              ? 'recommendations.applyFailed'
              : 'recommendations.dismissFailed',
            { modelName: actionError.modelName },
          )}
          actionClose={<AlertActionCloseButton onClose={() => setActionError(null)} />}
          style={{ marginBottom: 'var(--pf-t--global--spacer--md)' }}
        >
          {actionError.message}
        </Alert>
      )}

      {records.length === 0 ? (
        <EmptyState headingLevel="h3" titleText={t('recommendations.empty.title')}>
          <EmptyStateBody>{t('recommendations.empty.body')}</EmptyStateBody>
        </EmptyState>
      ) : (
        <Table aria-label={t('recommendations.tableLabel')} variant="compact">
          <Thead>
            <Tr>
              <Th>{t('recommendations.columns.status')}</Th>
              <Th>{t('recommendations.columns.model')}</Th>
              <Th>{t('recommendations.columns.move')}</Th>
              <Th>{t('recommendations.columns.reason')}</Th>
              <Th>{t('recommendations.columns.footprint')}</Th>
              <Th>{t('recommendations.columns.created')}</Th>
              <Th>{t('recommendations.columns.initiatedBy')}</Th>
              {isAdmin && <Th>{t('recommendations.columns.actions')}</Th>}
            </Tr>
          </Thead>
          <Tbody>
            {orderRecommendations(records).map((r) => (
              <Tr key={r.id}>
                <Td dataLabel={t('recommendations.columns.status')}>
                  <Label
                    color={getRecommendationStatusColor(r.status)}
                    isCompact
                    icon={
                      r.status === RebalanceRecommendationStatus.APPLYING ? (
                        <Spinner size="sm" aria-hidden="true" />
                      ) : undefined
                    }
                  >
                    {t(`recommendations.status.${r.status}`)}
                  </Label>
                  {r.status === RebalanceRecommendationStatus.FAILED && r.failureReason && (
                    <div>
                      <Content component="small">
                        {t('recommendations.failureReason', { reason: r.failureReason })}
                      </Content>
                    </div>
                  )}
                </Td>
                <Td dataLabel={t('recommendations.columns.model')}>
                  <Link to={`/models/${encodeURIComponent(r.modelName)}`}>{r.modelName}</Link>
                </Td>
                <Td dataLabel={t('recommendations.columns.move')}>
                  <Link to={`/workers/${encodeURIComponent(r.trigger.workerId)}`}>
                    {r.trigger.workerId}
                  </Link>{' '}
                  {t('recommendations.gpu', { index: r.trigger.deviceIndex })}{' '}
                  <span aria-hidden="true">
                    <ArrowRightIcon />
                  </span>
                  <span className="pf-v6-screen-reader">{t('recommendations.to')}</span>{' '}
                  <Link to={`/workers/${encodeURIComponent(r.target.workerId)}`}>
                    {r.target.workerId}
                  </Link>{' '}
                  {t('recommendations.gpus', {
                    count: r.target.deviceIndices.length,
                    indices: r.target.deviceIndices.join(', '),
                  })}
                </Td>
                <Td dataLabel={t('recommendations.columns.reason')}>
                  {t('recommendations.reason', {
                    signal: t(`signal.${r.trigger.signal}`),
                    percent: formatPercentage(r.trigger.usedBytes, r.trigger.totalBytes),
                    used: formatBytes(r.trigger.usedBytes),
                    total: formatBytes(r.trigger.totalBytes),
                    threshold: r.trigger.thresholdPercent,
                    target: r.trigger.releaseTargetPercent,
                  })}
                  <div>
                    <Content component="small">
                      {t(r.sufficient ? 'recommendations.sufficient' : 'recommendations.partial')}
                    </Content>
                  </div>
                </Td>
                <Td dataLabel={t('recommendations.columns.footprint')}>
                  {formatBytes(r.footprintBytes)}
                </Td>
                <Td dataLabel={t('recommendations.columns.created')}>
                  {formatDateTime(r.createdAt)}
                </Td>
                <Td dataLabel={t('recommendations.columns.initiatedBy')}>
                  {!r.initiatedBy
                    ? '—'
                    : r.initiatedBy === SYSTEM_REBALANCER_ACTOR
                      ? t('recommendations.initiatedBySystem')
                      : r.initiatedBy}
                </Td>
                {isAdmin && (
                  <Td dataLabel={t('recommendations.columns.actions')} isActionCell>
                    {r.status === RebalanceRecommendationStatus.PROPOSED && (
                      <>
                        <Button
                          variant="primary"
                          size="sm"
                          aria-label={t('recommendations.applyAria', { modelName: r.modelName })}
                          isDisabled={busy}
                          onClick={() => setApplyTargetId(r.id)}
                        >
                          {t('recommendations.apply')}
                        </Button>{' '}
                        <Button
                          variant="secondary"
                          size="sm"
                          aria-label={t('recommendations.dismissAria', { modelName: r.modelName })}
                          isLoading={dismiss.isPending && dismiss.variables === r.id}
                          isDisabled={busy}
                          onClick={() => {
                            setActionError(null);
                            dismiss.mutate(r.id, { onError: (e) => showError('dismiss', r, e) });
                          }}
                        >
                          {t('recommendations.dismiss')}
                        </Button>
                      </>
                    )}
                  </Td>
                )}
              </Tr>
            ))}
          </Tbody>
        </Table>
      )}

      <ApplyRecommendationModal
        record={applyTarget}
        isPending={apply.isPending}
        onCancel={() => setApplyTargetId(null)}
        onConfirm={() => {
          if (!applyTarget) return;
          const record = applyTarget;
          setActionError(null);
          apply.mutate(record.id, {
            onSuccess: () => setApplyTargetId(null),
            onError: (e) => {
              setApplyTargetId(null);
              showError('apply', record, e);
            },
          });
        }}
      />
    </>
  );
}
