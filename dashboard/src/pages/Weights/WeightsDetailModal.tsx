import { useTranslation } from 'react-i18next';
import {
  Alert,
  AlertVariant,
  Button,
  Content,
  DescriptionList,
  DescriptionListDescription,
  DescriptionListGroup,
  DescriptionListTerm,
  Label,
  LabelGroup,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  ModalVariant,
  Spinner,
  Title,
} from '@patternfly/react-core';
import { WeightsManifestHintsFormat } from '@sardeenz/types';
import { ApiError } from '../../api/client';
import type { WeightsEntry } from '../../api/client';
import { useWeightsProvenance } from '../../hooks/useWeightsPlacements';
import { formatBytes, formatDateTime } from '../../utils/format';

export function WeightsDetailModal({
  entry,
  isOpen,
  onClose,
}: {
  entry: WeightsEntry | null;
  isOpen: boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation('weights');
  const { t: tCommon } = useTranslation('common');
  const provenance = useWeightsProvenance(entry?.relativePath ?? '', isOpen && entry !== null);
  const { manifestHints } = entry ?? { manifestHints: undefined };

  const hintLabels: string[] = [];
  if (manifestHints) {
    if (manifestHints.format !== WeightsManifestHintsFormat.none) {
      hintLabels.push(t(`hints.format.${manifestHints.format}`));
    }
    if (manifestHints.sharded) hintLabels.push(t('hints.sharded'));
    if (manifestHints.hasTokenizer) hintLabels.push(t('hints.tokenizer'));
    if (manifestHints.hasConfig) hintLabels.push(t('hints.hasConfig'));
  }

  return (
    <Modal
      variant={ModalVariant.medium}
      isOpen={isOpen}
      onClose={onClose}
      aria-label={t('detail.title')}
    >
      <ModalHeader title={t('detail.title')} />
      <ModalBody>
        {entry && (
          <>
            <DescriptionList
              isHorizontal
              horizontalTermWidthModifier={{ default: '20ch' }}
              style={{ marginBottom: 'var(--pf-t--global--spacer--lg)' }}
            >
              <DescriptionListGroup>
                <DescriptionListTerm>{t('detail.fields.name')}</DescriptionListTerm>
                <DescriptionListDescription>{entry.name}</DescriptionListDescription>
              </DescriptionListGroup>

              <DescriptionListGroup>
                <DescriptionListTerm>{t('detail.fields.relativePath')}</DescriptionListTerm>
                <DescriptionListDescription>
                  <code style={{ fontFamily: 'var(--pf-t--global--font--family--mono)' }}>
                    {entry.relativePath}
                  </code>
                </DescriptionListDescription>
              </DescriptionListGroup>

              <DescriptionListGroup>
                <DescriptionListTerm>{t('detail.fields.path')}</DescriptionListTerm>
                <DescriptionListDescription>
                  <code style={{ fontFamily: 'var(--pf-t--global--font--family--mono)' }}>
                    {entry.path}
                  </code>
                </DescriptionListDescription>
              </DescriptionListGroup>

              <DescriptionListGroup>
                <DescriptionListTerm>{t('detail.fields.isModelDir')}</DescriptionListTerm>
                <DescriptionListDescription>
                  <Label isCompact color={entry.isModelDir ? 'green' : 'grey'}>
                    {t(entry.isModelDir ? 'type.modelDir' : 'type.directory')}
                  </Label>
                </DescriptionListDescription>
              </DescriptionListGroup>

              {entry.fileCount > 0 && (
                <DescriptionListGroup>
                  <DescriptionListTerm>{t('detail.fields.size')}</DescriptionListTerm>
                  <DescriptionListDescription>
                    {entry.sizeCapped
                      ? t('size.atLeast', { size: formatBytes(entry.sizeBytes) })
                      : formatBytes(entry.sizeBytes)}
                  </DescriptionListDescription>
                </DescriptionListGroup>
              )}

              {entry.fileCount > 0 && (
                <DescriptionListGroup>
                  <DescriptionListTerm>{t('detail.fields.fileCount')}</DescriptionListTerm>
                  <DescriptionListDescription>
                    {entry.sizeCapped
                      ? t('size.atLeastCount', { count: entry.fileCount })
                      : entry.fileCount}
                  </DescriptionListDescription>
                </DescriptionListGroup>
              )}

              {hintLabels.length > 0 && (
                <DescriptionListGroup>
                  <DescriptionListTerm>{t('detail.fields.hints')}</DescriptionListTerm>
                  <DescriptionListDescription>
                    <LabelGroup numLabels={6}>
                      {hintLabels.map((label) => (
                        <Label key={label} isCompact>
                          {label}
                        </Label>
                      ))}
                    </LabelGroup>
                  </DescriptionListDescription>
                </DescriptionListGroup>
              )}
            </DescriptionList>

            <Title
              headingLevel="h3"
              size="md"
              style={{ marginBottom: 'var(--pf-t--global--spacer--sm)' }}
            >
              {t('detail.provenance.title')}
            </Title>

            {provenance.isPending ? (
              <Spinner size="lg" aria-label={t('detail.provenance.title')} />
            ) : provenance.isError ? (
              // A provenance 404 is a state, not a failure: the directory carries no
              // `.sardeenz-weights.json` sidecar, so the platform never placed it (or placed it
              // before the sidecar existed).
              provenance.error instanceof ApiError && provenance.error.status === 404 ? (
                <Content>
                  <Content component="p">{t('detail.provenance.unrecorded')}</Content>
                  <Content component="small">{t('detail.provenance.unrecordedBody')}</Content>
                </Content>
              ) : (
                <Alert variant={AlertVariant.danger} isInline title={t('detail.provenance.title')}>
                  {provenance.error instanceof Error
                    ? provenance.error.message
                    : tCommon('errors.unexpected')}
                </Alert>
              )
            ) : (
              <DescriptionList isHorizontal horizontalTermWidthModifier={{ default: '20ch' }}>
                <DescriptionListGroup>
                  <DescriptionListTerm>{t('detail.provenance.reference')}</DescriptionListTerm>
                  <DescriptionListDescription>
                    <code style={{ fontFamily: 'var(--pf-t--global--font--family--mono)' }}>
                      {provenance.data?.reference}
                    </code>
                  </DescriptionListDescription>
                </DescriptionListGroup>

                <DescriptionListGroup>
                  <DescriptionListTerm>{t('detail.provenance.digest')}</DescriptionListTerm>
                  <DescriptionListDescription>
                    <code style={{ fontFamily: 'var(--pf-t--global--font--family--mono)' }}>
                      {provenance.data?.digest}
                    </code>
                  </DescriptionListDescription>
                </DescriptionListGroup>

                <DescriptionListGroup>
                  <DescriptionListTerm>{t('detail.provenance.actor')}</DescriptionListTerm>
                  <DescriptionListDescription>{provenance.data?.actor}</DescriptionListDescription>
                </DescriptionListGroup>

                <DescriptionListGroup>
                  <DescriptionListTerm>{t('detail.provenance.placedAt')}</DescriptionListTerm>
                  <DescriptionListDescription>
                    {formatDateTime(provenance.data?.placedAt)}
                  </DescriptionListDescription>
                </DescriptionListGroup>
              </DescriptionList>
            )}
          </>
        )}
      </ModalBody>
      <ModalFooter>
        <Button variant="link" onClick={onClose}>
          {tCommon('actions.close')}
        </Button>
      </ModalFooter>
    </Modal>
  );
}
