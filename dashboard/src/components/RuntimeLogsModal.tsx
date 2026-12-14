import { useTranslation } from 'react-i18next';
import {
  Modal,
  ModalVariant,
  ModalHeader,
  ModalBody,
  ModalFooter,
  Button,
  Content,
  Flex,
  FlexItem,
} from '@patternfly/react-core';
import { useModelLogs } from '../hooks/useModelLogs';
import { LogViewer } from './LogViewer';

interface RuntimeLogsModalProps {
  modelName: string;
  instanceId: string;
  isOpen: boolean;
  onClose: () => void;
}

/**
 * Live tail of a running instance's runtime output (#437): what the engine prints after startup —
 * request errors, tracebacks, out-of-memory messages. Opens its own SSE connection only while the
 * modal is open; closing (or unmounting) it closes the stream, which tears the relay down through
 * the BFF and the control plane to the worker, so nothing is streamed when no view is open.
 *
 * The worker replays its bounded buffer of recent lines first, then follows live. The stream ends
 * when the runner stops. Distinct from "View starting logs" (DeployLogsModal), which replays the
 * durable startup history and is unchanged.
 */
export function RuntimeLogsModal({
  modelName,
  instanceId,
  isOpen,
  onClose,
}: RuntimeLogsModalProps) {
  const { t } = useTranslation('models');
  const { t: tCommon } = useTranslation('common');
  const { logs, isConnected, ended, failed } = useModelLogs(
    modelName,
    instanceId,
    isOpen,
    'runtime',
  );

  return (
    <Modal
      variant={ModalVariant.large}
      isOpen={isOpen}
      onClose={onClose}
      aria-label={t('logs.runtime.modalTitle')}
    >
      <ModalHeader
        title={t('logs.runtime.modalTitle')}
        description={
          <Flex alignItems={{ default: 'alignItemsCenter' }} gap={{ default: 'gapSm' }}>
            <FlexItem>
              <code style={{ fontFamily: 'var(--pf-t--global--font--family--mono)' }}>
                {modelName} / {instanceId}
              </code>
            </FlexItem>
          </Flex>
        }
      />
      <ModalBody>
        <Content
          component="p"
          style={{
            marginBottom: 'var(--pf-t--global--spacer--md)',
            color: 'var(--pf-t--global--text--color--subtle)',
          }}
        >
          {t('logs.runtime.description')}
        </Content>
        <LogViewer
          logs={logs}
          isConnected={isConnected}
          ended={ended}
          failed={failed}
          endedLabel={t('logs.runtime.ended')}
          emptyEndedLabel={t('logs.runtime.noOutput')}
        />
      </ModalBody>
      <ModalFooter>
        <Button variant="secondary" onClick={onClose}>
          {tCommon('actions.close')}
        </Button>
      </ModalFooter>
    </Modal>
  );
}
