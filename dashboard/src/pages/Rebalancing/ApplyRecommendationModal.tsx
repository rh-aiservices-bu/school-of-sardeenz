import { useTranslation } from 'react-i18next';
import {
  Button,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  ModalVariant,
} from '@patternfly/react-core';
import type { RebalanceRecommendation } from '../../api/client';

export function ApplyRecommendationModal({
  record,
  isPending,
  onConfirm,
  onCancel,
}: {
  record: RebalanceRecommendation | null;
  isPending: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation('rebalancing');
  const { t: tCommon } = useTranslation('common');

  return (
    <Modal
      variant={ModalVariant.small}
      isOpen={record !== null}
      onClose={onCancel}
      aria-label={t('applyModal.title')}
    >
      <ModalHeader title={t('applyModal.title')} />
      <ModalBody>
        {record && (
          <>
            <p>
              {t('applyModal.description', {
                modelName: record.modelName,
                instanceId: record.sourceInstanceId,
                from: `${record.trigger.workerId} ${t('recommendations.gpu', { index: record.trigger.deviceIndex })}`,
                to: `${record.target.workerId} ${t('recommendations.gpus', {
                  count: record.target.deviceIndices.length,
                  indices: record.target.deviceIndices.join(', '),
                })}`,
              })}
            </p>
            <p>{t('applyModal.explain')}</p>
          </>
        )}
      </ModalBody>
      <ModalFooter>
        <Button variant="primary" onClick={onConfirm} isLoading={isPending} isDisabled={isPending}>
          {t('applyModal.submit')}
        </Button>
        <Button variant="link" onClick={onCancel}>
          {tCommon('actions.cancel')}
        </Button>
      </ModalFooter>
    </Modal>
  );
}
