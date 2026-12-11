import { useTranslation } from 'react-i18next';
import {
  Alert,
  Content,
  ContentVariants,
  EmptyState,
  EmptyStateBody,
  Flex,
  FlexItem,
  PageSection,
  Spinner,
  Title,
} from '@patternfly/react-core';
import { RebalancingMode } from '@sardeenz/types';
import { ApiError } from '../../api/client';
import { useAuth } from '../../contexts/AuthContext';
import { useClusterMemory } from '../../hooks/useCluster';
import { useRebalancing } from '../../hooks/useRebalancing';
import { formatDateTime } from '../../utils/format';
import { unmeasuredWorkerIds } from '../../utils/rebalancing';
import { PressuredDevicesTable } from './PressuredDevicesTable';
import { RebalancingModeCard } from './RebalancingModeCard';
import { RecommendationsTable } from './RecommendationsTable';

export function RebalancingPage() {
  const { t } = useTranslation('rebalancing');
  const { isAdmin } = useAuth();
  const { data, isPending, error } = useRebalancing();
  const memory = useClusterMemory();
  const unmeasured = unmeasuredWorkerIds(memory.data);

  return (
    <PageSection>
      <Flex direction={{ default: 'column' }} gap={{ default: 'gapLg' }}>
        <FlexItem>
          <Content>
            <Title headingLevel="h1" size="2xl">
              {t('page.title')}
            </Title>
          </Content>
          <Content component={ContentVariants.p}>{t('page.description')}</Content>
        </FlexItem>

        {isPending && !error && (
          <FlexItem>
            <Spinner size="xl" aria-label={t('page.loading')} />
          </FlexItem>
        )}

        {error && (
          <FlexItem>
            <Alert variant="danger" isInline title={t('errors.loadFailed')}>
              {error instanceof ApiError && error.status === 503 && error.code === 'DATABASE_ERROR'
                ? t('errors.databaseUnavailable')
                : error.message}
            </Alert>
          </FlexItem>
        )}

        {data?.breaker.open && (
          <FlexItem>
            <Alert variant="warning" isInline title={t('breaker.title')}>
              {data.breaker.openUntil
                ? t('breaker.body', {
                    count: data.breaker.consecutiveFailures,
                    until: formatDateTime(data.breaker.openUntil),
                  })
                : t('breaker.bodyNoUntil', { count: data.breaker.consecutiveFailures })}
            </Alert>
          </FlexItem>
        )}

        {data && unmeasured.length > 0 && (
          <FlexItem>
            <Alert variant="info" isInline isPlain title={t('notice.unmeasured.title')}>
              {t('notice.unmeasured.body', { workers: unmeasured.join(', ') })}
            </Alert>
          </FlexItem>
        )}

        {data && (
          <>
            <FlexItem>
              <RebalancingModeCard status={data} isAdmin={isAdmin} />
            </FlexItem>

            <FlexItem>
              {data.settings.mode === RebalancingMode.off ? (
                <EmptyState headingLevel="h2" titleText={t('off.title')}>
                  <EmptyStateBody>{t('off.body')}</EmptyStateBody>
                </EmptyState>
              ) : (
                <PressuredDevicesTable devices={data.pressuredDevices} />
              )}
            </FlexItem>

            {(data.settings.mode !== RebalancingMode.off || data.recommendations.length > 0) && (
              <FlexItem>
                <RecommendationsTable records={data.recommendations} isAdmin={isAdmin} />
              </FlexItem>
            )}
          </>
        )}
      </Flex>
    </PageSection>
  );
}
