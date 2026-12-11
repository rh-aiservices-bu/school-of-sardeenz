import { useState } from 'react';
import {
  Alert,
  Breadcrumb,
  BreadcrumbItem,
  Button,
  Content,
  ContentVariants,
  Dropdown,
  DropdownItem,
  DropdownList,
  EmptyState,
  EmptyStateBody,
  Flex,
  FlexItem,
  Label,
  LabelGroup,
  MenuToggle,
  PageSection,
  Spinner,
  Title,
  Toolbar,
  ToolbarContent,
  ToolbarItem,
} from '@patternfly/react-core';
import { EllipsisVIcon, FolderIcon } from '@patternfly/react-icons';
import { Table, Tbody, Td, Th, Thead, Tr } from '@patternfly/react-table';
import { useTranslation } from 'react-i18next';
import { WeightsManifestHintsFormat } from '@sardeenz/types';
import type { WeightsEntry, WeightsPlacementStatus } from '../../api/client';
import { useAuth } from '../../contexts/AuthContext';
import { useWeights } from '../../hooks/useWeights';
import {
  isPlacementActive,
  useCancelWeightsPlacement,
  useWeightsPlacements,
} from '../../hooks/useWeightsPlacements';
import { formatBytes } from '../../utils/format';
import { PlaceWeightsModal } from './PlaceWeightsModal';
import { WeightsDetailModal } from './WeightsDetailModal';
import { WeightsPlacements } from './WeightsPlacements';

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
  if (hints.hasConfig) labels.push(t('hints.hasConfig'));

  if (labels.length === 0) return <>—</>;
  return (
    <LabelGroup numLabels={4}>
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
  isAdmin,
  placement,
  menuOpen,
  onMenuToggle,
  onDetails,
  onCancel,
}: {
  entry: WeightsEntry;
  onDescend: (relativePath: string) => void;
  isAdmin: boolean;
  placement?: WeightsPlacementStatus;
  menuOpen: boolean;
  onMenuToggle: (open: boolean) => void;
  onDetails: (entry: WeightsEntry) => void;
  onCancel: (id: string) => void;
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
      {/* Details is readable by everyone (`admin-readonly` included); only the placement write
          actions inside the menu are admin-only. */}
      <Td dataLabel={t('detail.actionsColumn')} isActionCell>
        <Dropdown
          isOpen={menuOpen}
          onSelect={() => onMenuToggle(false)}
          onOpenChange={(open) => {
            if (!open) onMenuToggle(false);
          }}
          toggle={(toggleRef) => (
            <MenuToggle
              ref={toggleRef}
              variant="plain"
              isExpanded={menuOpen}
              onClick={() => onMenuToggle(!menuOpen)}
              aria-label={t('detail.actions', { name: entry.name })}
            >
              <EllipsisVIcon />
            </MenuToggle>
          )}
          popperProps={{ position: 'right' }}
        >
          <DropdownList>
            <DropdownItem
              key="details"
              onClick={() => {
                onMenuToggle(false);
                onDetails(entry);
              }}
            >
              {t('detail.menuItem')}
            </DropdownItem>
            {isAdmin && placement && isPlacementActive(placement.state) && (
              <DropdownItem
                key="cancel"
                isDanger
                onClick={() => {
                  onMenuToggle(false);
                  onCancel(placement.id);
                }}
              >
                {t('placement.cancel')}
              </DropdownItem>
            )}
          </DropdownList>
        </Dropdown>
      </Td>
    </Tr>
  );
}

export function WeightsPage() {
  const { t } = useTranslation('weights');
  const { t: tCommon } = useTranslation('common');
  const { isAdmin } = useAuth();
  const [relativePath, setRelativePath] = useState('');
  const [placeOpen, setPlaceOpen] = useState(false);
  const [detailEntry, setDetailEntry] = useState<WeightsEntry | null>(null);
  const [openMenu, setOpenMenu] = useState<string | null>(null);
  const { data, isLoading, isError, error } = useWeights(relativePath, true);
  const placements = useWeightsPlacements();
  const cancelPlacement = useCancelWeightsPlacement();

  const crumbs = relativePath
    ? relativePath.split('/').map((name, i, parts) => ({
        name,
        path: parts.slice(0, i + 1).join('/'),
      }))
    : [];
  const entries = data?.entries ?? [];

  // A placement row and a directory row are the same single-segment name.
  const placementFor = (name: string) => placements.data?.find((row) => row.name === name);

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

        {isAdmin && (
          <FlexItem>
            <Toolbar>
              <ToolbarContent>
                <ToolbarItem align={{ default: 'alignEnd' }}>
                  <Button variant="primary" onClick={() => setPlaceOpen(true)}>
                    {t('placement.action')}
                  </Button>
                </ToolbarItem>
              </ToolbarContent>
            </Toolbar>
          </FlexItem>
        )}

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
                  <Th>{t('detail.actionsColumn')}</Th>
                </Tr>
              </Thead>
              <Tbody>
                {entries.map((entry) => (
                  <WeightsRow
                    key={entry.relativePath}
                    entry={entry}
                    onDescend={setRelativePath}
                    isAdmin={isAdmin}
                    placement={placementFor(entry.name)}
                    menuOpen={openMenu === entry.relativePath}
                    onMenuToggle={(open) => setOpenMenu(open ? entry.relativePath : null)}
                    onDetails={setDetailEntry}
                    onCancel={(id) => cancelPlacement.mutate(id)}
                  />
                ))}
              </Tbody>
            </Table>
          </FlexItem>
        )}

        <FlexItem>
          <WeightsPlacements />
        </FlexItem>
      </Flex>

      <PlaceWeightsModal isOpen={placeOpen} onClose={() => setPlaceOpen(false)} />
      <WeightsDetailModal
        entry={detailEntry}
        isOpen={detailEntry !== null}
        onClose={() => setDetailEntry(null)}
      />
    </PageSection>
  );
}
