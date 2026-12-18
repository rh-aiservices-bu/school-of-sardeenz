import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Alert,
  AlertActionCloseButton,
  Button,
  Content,
  EmptyState,
  EmptyStateBody,
  Flex,
  FlexItem,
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
  id: string; // record id — Retry re-issues the same mutation
  modelName: string;
  kind: 'apply' | 'dismiss';
  message: string;
  variant: 'warning' | 'danger';
  retryable: boolean; // 503 NOT_LEADER: the refusal claimed nothing
}

export function RecommendationsTable({
  records,
  isAdmin,
}: {
  records: RebalanceRecommendation[];
  isAdmin: boolean;
}) {
  const { t } = useTranslation('rebalancing');
  const { t: tCommon } = useTranslation('common');
  const apply = useApplyRecommendation();
  const dismiss = useDismissRecommendation();
  const [applyTargetId, setApplyTargetId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<ActionError | null>(null);

  const showError = (
    kind: 'apply' | 'dismiss',
    target: { id: string; modelName: string },
    err: unknown,
  ) => {
    const { key, values } = recommendationErrorMessage(err);
    setActionError({
      id: target.id,
      modelName: target.modelName,
      kind,
      message: t(key, values),
      variant: err instanceof ApiError && err.status === 409 ? 'warning' : 'danger',
      // The same predicate as the client's retry class: a NOT_LEADER refusal claimed nothing, so
      // re-issuing the mutation is safe.
      retryable: err instanceof ApiError && err.status === 503 && err.code === 'NOT_LEADER',
    });
  };

  // Re-issues the mutation; it does not re-open the Apply confirmation. A NOT_LEADER refusal
  // executed nothing, so the operator's confirmed intent still stands, and a retried apply that
  // did commit answers 409 recommendation-not-proposed (warning) on the refetch.
  const retry = () => {
    const current = actionError;
    if (!current) return;
    const target = { id: current.id, modelName: current.modelName };
    const callbacks = {
      onSuccess: () => setActionError(null),
      onError: (e: unknown) => showError(current.kind, target, e),
    };
    if (current.kind === 'apply') apply.mutate(current.id, callbacks);
    else dismiss.mutate(current.id, callbacks);
  };

  // Derived from the live records so the dialog closes when the record settled elsewhere.
  const found = applyTargetId ? records.find((r) => r.id === applyTargetId) : undefined;
  const applyTarget =
    found && found.status === RebalanceRecommendationStatus.PROPOSED ? found : null;

  const busy = apply.isPending || dismiss.isPending;
  // A Retry button on a settled row would be dead: the record must still be proposed.
  const retryVisible =
    actionError !== null &&
    actionError.retryable &&
    records.some(
      (r) => r.id === actionError.id && r.status === RebalanceRecommendationStatus.PROPOSED,
    );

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
          actionLinks={
            retryVisible ? (
              <Button
                variant="secondary"
                size="sm"
                isDisabled={busy}
                isLoading={actionError.kind === 'apply' ? apply.isPending : dismiss.isPending}
                onClick={retry}
              >
                {tCommon('actions.retry')}
              </Button>
            ) : undefined
          }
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
        <div style={{ overflowX: 'auto' }}>
          <Table aria-label={t('recommendations.tableLabel')} variant="compact">
            <Thead>
              <Tr>
                <Th>{t('recommendations.columns.status')}</Th>
                <Th modifier="nowrap">{t('recommendations.columns.model')}</Th>
                <Th modifier="nowrap">{t('recommendations.columns.move')}</Th>
                <Th>{t('recommendations.columns.reason')}</Th>
                <Th modifier="nowrap" style={{ minWidth: '9ch' }}>
                  {t('recommendations.columns.footprint')}
                </Th>
                <Th modifier="nowrap">{t('recommendations.columns.created')}</Th>
                {/* Cell holds an asserted actor (free text, up to 256 chars): it must wrap, so only
                  the header gets nowrap. */}
                <Th modifier="nowrap" style={{ minWidth: '13ch' }}>
                  {t('recommendations.columns.initiatedBy')}
                </Th>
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
                  <Td dataLabel={t('recommendations.columns.model')} modifier="nowrap">
                    <Link to={`/models/${encodeURIComponent(r.modelName)}`}>{r.modelName}</Link>
                  </Td>
                  {/* Each worker id is unbreakable (a hyphenated id must not split); the cell itself
                    may wrap between its parts, or a long id pushes the table past the page at
                    1440 px. */}
                  <Td dataLabel={t('recommendations.columns.move')}>
                    <Link
                      to={`/workers/${encodeURIComponent(r.trigger.workerId)}`}
                      style={{ whiteSpace: 'nowrap' }}
                    >
                      {r.trigger.workerId}
                    </Link>{' '}
                    {t('recommendations.gpu', { index: r.trigger.deviceIndex })}{' '}
                    <span aria-hidden="true">
                      <ArrowRightIcon />
                    </span>
                    <span className="pf-v6-screen-reader">{t('recommendations.to')}</span>{' '}
                    <Link
                      to={`/workers/${encodeURIComponent(r.target.workerId)}`}
                      style={{ whiteSpace: 'nowrap' }}
                    >
                      {r.target.workerId}
                    </Link>{' '}
                    {t('recommendations.gpus', {
                      count: r.target.deviceIndices.length,
                      indices: r.target.deviceIndices.join(', '),
                    })}
                  </Td>
                  <Td dataLabel={t('recommendations.columns.reason')}>
                    {/* Bounded inner block: this table is auto-laid-out, so a cell max-width is not
                      honoured while an inner block's is. */}
                    <div style={{ minWidth: '22ch', maxWidth: '32ch' }}>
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
                          {t(
                            r.sufficient ? 'recommendations.sufficient' : 'recommendations.partial',
                          )}
                        </Content>
                      </div>
                    </div>
                  </Td>
                  <Td
                    dataLabel={t('recommendations.columns.footprint')}
                    modifier="nowrap"
                    style={{ minWidth: '9ch' }}
                  >
                    {formatBytes(r.footprintBytes)}
                  </Td>
                  <Td dataLabel={t('recommendations.columns.created')} modifier="nowrap">
                    {formatDateTime(r.createdAt)}
                  </Td>
                  <Td dataLabel={t('recommendations.columns.initiatedBy')}>
                    {r.status === RebalanceRecommendationStatus.DISMISSED
                      ? r.dismissedBy
                        ? t('recommendations.dismissedBy', { actor: r.dismissedBy })
                        : '—'
                      : !r.initiatedBy
                        ? '—'
                        : r.initiatedBy === SYSTEM_REBALANCER_ACTOR
                          ? t('recommendations.initiatedBySystem')
                          : r.initiatedBy}
                  </Td>
                  {isAdmin && (
                    <Td dataLabel={t('recommendations.columns.actions')} isActionCell>
                      {r.status === RebalanceRecommendationStatus.PROPOSED && (
                        <Flex
                          direction={{ default: 'column' }}
                          gap={{ default: 'gapSm' }}
                          alignItems={{ default: 'alignItemsCenter' }}
                        >
                          <FlexItem>
                            <Button
                              variant="primary"
                              size="sm"
                              aria-label={t('recommendations.applyAria', {
                                modelName: r.modelName,
                              })}
                              isLoading={apply.isPending && apply.variables === r.id}
                              isDisabled={busy}
                              onClick={() => setApplyTargetId(r.id)}
                            >
                              {t('recommendations.apply')}
                            </Button>
                          </FlexItem>
                          <FlexItem>
                            <Button
                              variant="secondary"
                              size="sm"
                              aria-label={t('recommendations.dismissAria', {
                                modelName: r.modelName,
                              })}
                              isLoading={dismiss.isPending && dismiss.variables === r.id}
                              isDisabled={busy}
                              onClick={() => {
                                setActionError(null);
                                dismiss.mutate(r.id, {
                                  onError: (e) => showError('dismiss', r, e),
                                });
                              }}
                            >
                              {t('recommendations.dismiss')}
                            </Button>
                          </FlexItem>
                        </Flex>
                      )}
                    </Td>
                  )}
                </Tr>
              ))}
            </Tbody>
          </Table>
        </div>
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
