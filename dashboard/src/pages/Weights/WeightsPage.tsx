import { useState } from 'react';
import {
  Alert,
  Breadcrumb,
  BreadcrumbItem,
  Button,
  Content,
  ContentVariants,
  EmptyState,
  EmptyStateBody,
  Flex,
  FlexItem,
  Label,
  LabelGroup,
  PageSection,
  Spinner,
  Title,
} from '@patternfly/react-core';
import { FolderIcon } from '@patternfly/react-icons';
import { Table, Tbody, Td, Th, Thead, Tr } from '@patternfly/react-table';
import { useTranslation } from 'react-i18next';
import { WeightsManifestHintsFormat } from '@sardeenz/types';
import type { WeightsEntry } from '../../api/client';
import { useWeights } from '../../hooks/useWeights';
import { formatBytes } from '../../utils/format';

// Filename-only hints for one directory: no file is opened, so a hint can be absent even on a
// real model directory (a sharded checkpoint whose manifest landed after the listing, say).
function ManifestHints({ hints }: { hints: WeightsEntry['manifestHints'] }) {
  const { t } = useTranslation('weights');
  const labels: string[] = [];
  if (hints.format !== WeightsManifestHintsFormat.none) {
    labels.push(t(`hints.format.${hints.format}`));
  }
  if (hints.sharded) labels.push(t('hints.sharded'));
  if (hints.hasTokenizer) labels.push(t('hints.tokenizer'));

  if (labels.length === 0) return <>—</>;
  return (
    <LabelGroup numLabels={3}>
      {labels.map((label) => (
        <Label key={label} isCompact>
          {label}
        </Label>
      ))}
    </LabelGroup>
  );
}

function WeightsRow({
  entry,
  onDescend,
}: {
  entry: WeightsEntry;
  onDescend: (relativePath: string) => void;
}) {
  const { t } = useTranslation('weights');

  return (
    <Tr>
      <Td dataLabel={t('table.columns.name')}>
        <Button variant="link" isInline onClick={() => onDescend(entry.relativePath)}>
          {entry.name}
        </Button>
      </Td>
      <Td dataLabel={t('table.columns.type')}>
        <Label isCompact color={entry.isModelDir ? 'green' : 'grey'}>
          {t(entry.isModelDir ? 'type.modelDir' : 'type.directory')}
        </Label>
      </Td>
      <Td dataLabel={t('table.columns.size')}>
        {entry.sizeCapped
          ? t('size.atLeast', { size: formatBytes(entry.sizeBytes) })
          : entry.fileCount === 0
            ? '—'
            : formatBytes(entry.sizeBytes)}
      </Td>
      <Td dataLabel={t('table.columns.files')}>
        {entry.sizeCapped ? t('size.atLeastCount', { count: entry.fileCount }) : entry.fileCount}
      </Td>
      <Td dataLabel={t('table.columns.hints')}>
        <ManifestHints hints={entry.manifestHints} />
      </Td>
    </Tr>
  );
}

export function WeightsPage() {
  const { t } = useTranslation('weights');
  const { t: tCommon } = useTranslation('common');
  const [relativePath, setRelativePath] = useState('');
  const { data, isLoading, isError, error } = useWeights(relativePath, true);

  const crumbs = relativePath
    ? relativePath.split('/').map((name, i, parts) => ({
        name,
        path: parts.slice(0, i + 1).join('/'),
      }))
    : [];
  const entries = data?.entries ?? [];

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

        <FlexItem>
          <Breadcrumb>
            <BreadcrumbItem
              component="button"
              isActive={crumbs.length === 0}
              onClick={() => setRelativePath('')}
            >
              {t('breadcrumb.root')}
            </BreadcrumbItem>
            {crumbs.map((crumb, i) => (
              <BreadcrumbItem
                key={crumb.path}
                component="button"
                isActive={i === crumbs.length - 1}
                onClick={() => setRelativePath(crumb.path)}
              >
                {crumb.name}
              </BreadcrumbItem>
            ))}
          </Breadcrumb>
        </FlexItem>

        {isLoading && (
          <FlexItem>
            <Spinner size="xl" aria-label={t('page.title')} />
          </FlexItem>
        )}

        {isError && (
          <FlexItem>
            <Alert variant="danger" isInline title={t('errors.failedToLoad')}>
              {error instanceof Error ? error.message : tCommon('errors.unexpected')}
            </Alert>
          </FlexItem>
        )}

        {!isLoading && !isError && entries.length === 0 && (
          <FlexItem>
            <EmptyState headingLevel="h2" icon={FolderIcon} titleText={t('empty.title')}>
              <EmptyStateBody>{t('empty.body')}</EmptyStateBody>
            </EmptyState>
          </FlexItem>
        )}

        {!isLoading && !isError && entries.length > 0 && (
          <FlexItem>
            <Table aria-label={t('table.label')} variant="compact">
              <Thead>
                <Tr>
                  <Th>{t('table.columns.name')}</Th>
                  <Th>{t('table.columns.type')}</Th>
                  <Th>{t('table.columns.size')}</Th>
                  <Th>{t('table.columns.files')}</Th>
                  <Th>{t('table.columns.hints')}</Th>
                </Tr>
              </Thead>
              <Tbody>
                {entries.map((entry) => (
                  <WeightsRow key={entry.relativePath} entry={entry} onDescend={setRelativePath} />
                ))}
              </Tbody>
            </Table>
          </FlexItem>
        )}
      </Flex>
    </PageSection>
  );
}
