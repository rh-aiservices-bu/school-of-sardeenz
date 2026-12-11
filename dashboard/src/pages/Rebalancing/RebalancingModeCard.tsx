import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Alert,
  Button,
  Card,
  CardBody,
  CardTitle,
  Content,
  DescriptionList,
  DescriptionListDescription,
  DescriptionListGroup,
  DescriptionListTerm,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  ModalVariant,
  ToggleGroup,
  ToggleGroupItem,
} from '@patternfly/react-core';
import { RebalancingMode, RebalancingSettingsSource } from '@sardeenz/types';
import { ApiError, type RebalancingStatus } from '../../api/client';
import { useSetRebalancingMode } from '../../hooks/useRebalancing';
import { formatDateTime } from '../../utils/format';

const MODES = [RebalancingMode.off, RebalancingMode.advisory, RebalancingMode.automatic] as const;

export function RebalancingModeCard({
  status,
  isAdmin,
}: {
  status: RebalancingStatus;
  isAdmin: boolean;
}) {
  const { t } = useTranslation('rebalancing');
  const { t: tCommon } = useTranslation('common');
  const setMode = useSetRebalancingMode();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [modeError, setModeError] = useState<unknown>(null);
  const { settings, thresholds } = status;

  const requestMode = (mode: RebalancingMode) => {
    setModeError(null);
    if (mode === RebalancingMode.automatic) {
      setConfirmOpen(true);
      return;
    }
    setMode.mutate(mode, { onError: setModeError });
  };

  const close = () => setConfirmOpen(false);

  return (
    <Card>
      <CardTitle>{t('mode.title')}</CardTitle>
      <CardBody>
        <ToggleGroup aria-label={t('mode.ariaLabel')}>
          {MODES.map((m) => (
            <ToggleGroupItem
              key={m}
              text={t(`mode.options.${m}`)}
              buttonId={`rebalancing-mode-${m}`}
              isSelected={settings.mode === m}
              isDisabled={!isAdmin || setMode.isPending}
              onChange={(_event, selected) => {
                if (selected) requestMode(m);
              }}
            />
          ))}
        </ToggleGroup>

        <Content component="p">{t(`mode.description.${settings.mode}`)}</Content>
        {settings.source === RebalancingSettingsSource.stored &&
          settings.updatedBy &&
          settings.updatedAt && (
            <Content component="small">
              {t('mode.lastChanged', {
                actor: settings.updatedBy,
                time: formatDateTime(settings.updatedAt),
              })}
            </Content>
          )}
        {settings.source === RebalancingSettingsSource.default && (
          <Content component="small">{t('mode.sourceDefault')}</Content>
        )}
        {!isAdmin && (
          <div>
            <Content component="small">{tCommon('auth.readOnlyAction')}</Content>
          </div>
        )}

        {modeError !== null && (
          <Alert
            variant="danger"
            isInline
            title={t('mode.errors.title')}
            style={{ marginTop: 'var(--pf-t--global--spacer--md)' }}
          >
            {modeError instanceof ApiError &&
            modeError.status === 503 &&
            modeError.code === 'DATABASE_ERROR'
              ? t('mode.errors.notStored')
              : t('mode.errors.failed', {
                  message:
                    modeError instanceof Error ? modeError.message : t('mode.errors.unknown'),
                })}
          </Alert>
        )}

        <DescriptionList
          isHorizontal
          isCompact
          style={{ marginTop: 'var(--pf-t--global--spacer--md)' }}
        >
          <DescriptionListGroup>
            <DescriptionListTerm>{t('thresholds.policy')}</DescriptionListTerm>
            <DescriptionListDescription>
              {t(`thresholds.policyValue.${status.policy}`)}
            </DescriptionListDescription>
          </DescriptionListGroup>
          <DescriptionListGroup>
            <DescriptionListTerm>{t('thresholds.memory')}</DescriptionListTerm>
            <DescriptionListDescription>
              {t('thresholds.value', {
                threshold: thresholds.memoryThresholdPercent,
                target: thresholds.memoryReleaseTargetPercent,
              })}
            </DescriptionListDescription>
          </DescriptionListGroup>
          <DescriptionListGroup>
            <DescriptionListTerm>{t('thresholds.pool')}</DescriptionListTerm>
            <DescriptionListDescription>
              {t('thresholds.value', {
                threshold: thresholds.poolThresholdPercent,
                target: thresholds.poolReleaseTargetPercent,
              })}
            </DescriptionListDescription>
          </DescriptionListGroup>
          <DescriptionListGroup>
            <DescriptionListTerm>{t('thresholds.debounce')}</DescriptionListTerm>
            <DescriptionListDescription>
              {t('thresholds.debounceValue', { count: thresholds.debounceTicks })}
            </DescriptionListDescription>
          </DescriptionListGroup>
        </DescriptionList>
        <Content component="small">{t('thresholds.help')}</Content>
      </CardBody>

      <Modal
        variant={ModalVariant.small}
        isOpen={confirmOpen}
        onClose={close}
        aria-label={t('mode.confirm.title')}
      >
        <ModalHeader title={t('mode.confirm.title')} titleIconVariant="warning" />
        <ModalBody>{t('mode.confirm.body')}</ModalBody>
        <ModalFooter>
          <Button
            variant="primary"
            isLoading={setMode.isPending}
            isDisabled={setMode.isPending}
            onClick={() =>
              setMode.mutate(RebalancingMode.automatic, {
                onSuccess: close,
                onError: (e) => {
                  setModeError(e);
                  close();
                },
              })
            }
          >
            {t('mode.confirm.submit')}
          </Button>
          <Button variant="link" onClick={close}>
            {tCommon('actions.cancel')}
          </Button>
        </ModalFooter>
      </Modal>
    </Card>
  );
}
