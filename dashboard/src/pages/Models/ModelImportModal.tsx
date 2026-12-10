import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQueryClient } from '@tanstack/react-query';
import {
  Alert,
  Button,
  Checkbox,
  Content,
  FileUpload,
  Form,
  FormGroup,
  Label,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  ModalVariant,
  Progress,
  Radio,
  Spinner,
} from '@patternfly/react-core';
import { Table, Tbody, Td, Th, Thead, Tr } from '@patternfly/react-table';
import { ModelImportExistingPolicy, ModelImportMode, ModelImportState } from '@sardeenz/types';

import { ApiError, type ModelImportRequest, type ModelImportStatus } from '../../api/client';
import {
  TERMINAL_IMPORT_STATES,
  useModelImport,
  useModelImports,
  useStartModelImport,
} from '../../hooks/useModelImport';

const IMPORT_STATE_COLORS: Record<string, 'blue' | 'green' | 'orange' | 'red' | 'grey'> = {
  [ModelImportState.RUNNING]: 'blue',
  [ModelImportState.SUCCEEDED]: 'green',
  [ModelImportState.PARTIAL]: 'orange',
  [ModelImportState.FAILED]: 'red',
  [ModelImportState.INTERRUPTED]: 'grey',
};

interface BlockerDetail {
  modelName?: string;
  reason?: string;
}

interface EntryErrorDetail {
  index?: number;
  field?: string;
  message?: string;
}

/** One operation's settled state for the progress count. */
const isSettled = (state: string): boolean =>
  state === 'SUCCEEDED' || state === 'FAILED' || state === 'SKIPPED';

export function ModelImportModal({
  isOpen,
  onClose,
  onFinished,
}: {
  isOpen: boolean;
  onClose: () => void;
  onFinished: () => void;
}) {
  const { t } = useTranslation('models');
  const queryClient = useQueryClient();
  const imports = useModelImports();
  const startImport = useStartModelImport();

  const [documentText, setDocumentText] = useState('');
  const [filename, setFilename] = useState('');
  const [mode, setMode] = useState<ModelImportMode>(ModelImportMode.MERGE);
  const [onExisting, setOnExisting] = useState<ModelImportExistingPolicy>(
    ModelImportExistingPolicy.KEEP,
  );
  const [destructiveAcknowledged, setDestructiveAcknowledged] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [trackedId, setTrackedId] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<ApiError | null>(null);

  const status = useModelImport(trackedId ?? '');
  const lastUpdatedAt = useRef<string | undefined>(undefined);
  /** True once this view has observed the tracked job RUNNING (so its terminal state is new). */
  const sawRunning = useRef(false);

  // A different tracked job starts a new view (`lastUpdatedAt`/`sawRunning` describe one job).
  useEffect(() => {
    lastUpdatedAt.current = undefined;
    sawRunning.current = false;
  }, [trackedId]);

  // Reset the form on open. The tracked job survives (closing the dialog while one runs must not
  // lose the operator's view); a RUNNING job found on open is adopted below.
  useEffect(() => {
    if (!isOpen) return;
    setDocumentText('');
    setFilename('');
    setFileError(null);
    setSubmitError(null);
    setMode(ModelImportMode.MERGE);
    setOnExisting(ModelImportExistingPolicy.KEEP);
    setDestructiveAcknowledged(false);
  }, [isOpen]);

  // Adoption: a page reload (or a second operator's browser) shows the running job, not the form.
  useEffect(() => {
    if (!isOpen || trackedId !== null) return;
    const running = imports.data?.imports.find((row) => row.state === ModelImportState.RUNNING);
    if (running) setTrackedId(running.importId);
  }, [isOpen, trackedId, imports.data]);

  // Live model changes while polling: rows appear/disappear as operations settle. The terminal
  // transition is handled exactly once: `onFinished` (the list's invalidation) runs only for a
  // job this view watched RUN, never for one adopted already-terminal; and the list is never
  // invalidated twice for the same transition.
  useEffect(() => {
    const data = status.data;
    const updatedAt = data?.updatedAt;
    if (!data || !updatedAt || updatedAt === lastUpdatedAt.current) return;
    lastUpdatedAt.current = updatedAt;
    if (!TERMINAL_IMPORT_STATES.has(data.state)) {
      if (data.state === ModelImportState.RUNNING) sawRunning.current = true;
      void queryClient.invalidateQueries({ queryKey: ['models'] });
      return;
    }
    if (!sawRunning.current) return;
    sawRunning.current = false;
    onFinished();
  }, [status.data, queryClient, onFinished]);

  const destructive =
    mode === ModelImportMode.REPLACE_ALL || onExisting === ModelImportExistingPolicy.REPLACE;
  const canSubmit =
    documentText.trim().length > 0 &&
    (!destructive || destructiveAcknowledged) &&
    fileError === null &&
    !startImport.isPending;

  const handleSubmit = (): void => {
    setSubmitError(null);
    const body: ModelImportRequest = { mode, onExisting, document: documentText };
    startImport.mutate(body, {
      onSuccess: (started) => setTrackedId(started.importId),
      onError: (err) => {
        const error = err instanceof ApiError ? err : new ApiError(0, err.message);
        // Matrix row 23: a concurrent import answers 409 with the running job's id. Adopt that
        // job's progress view instead of a form error the operator cannot act on; the get query
        // serves its terminal result if it finished before this poll.
        const runningId = error.status === 409 ? error.details?.['importId'] : undefined;
        if (typeof runningId === 'string') {
          setTrackedId(runningId);
          void queryClient.invalidateQueries({ queryKey: ['models'] });
          return;
        }
        setSubmitError(error);
      },
    });
  };

  const handleClose = (): void => {
    // A terminal job is finished: drop it so the next open starts a new import. A running one is
    // kept so reopening resumes the same view.
    if (status.data && TERMINAL_IMPORT_STATES.has(status.data.state)) setTrackedId(null);
    onClose();
  };

  const blockers = Array.isArray(submitError?.details?.['blockers'])
    ? (submitError?.details?.['blockers'] as BlockerDetail[])
    : undefined;
  const entryErrors = Array.isArray(submitError?.details?.['errors'])
    ? (submitError?.details?.['errors'] as EntryErrorDetail[])
    : undefined;

  return (
    <Modal
      variant={ModalVariant.medium}
      isOpen={isOpen}
      onClose={handleClose}
      aria-label={t('import.title')}
    >
      <ModalHeader title={t('import.title')} />
      {trackedId !== null ? (
        status.data ? (
          <ImportProgressView
            status={status.data}
            onClose={handleClose}
            closeDisabled={status.data.state === ModelImportState.RUNNING}
          />
        ) : (
          <ModalBody>
            <Spinner aria-label={t('import.loading')} />
          </ModalBody>
        )
      ) : (
        <>
          <ModalBody>
            <Content component="p">{t('import.intro')}</Content>
            <Form>
              <FormGroup label={t('import.fileLabel')} isRequired fieldId="model-import-file">
                <FileUpload
                  id="model-import-file"
                  type="text"
                  aria-label={t('import.fileLabel')}
                  value={documentText}
                  filename={filename}
                  onDataChange={(_event, value) => setDocumentText(value)}
                  onFileInputChange={(_event, file) => {
                    setFilename(file.name);
                    setFileError(file.size > 1_048_576 ? t('import.fileTooLarge') : null);
                  }}
                  onClearClick={() => {
                    setDocumentText('');
                    setFilename('');
                    setFileError(null);
                  }}
                  browseButtonText={t('import.browse')}
                  dropzoneProps={{
                    accept: {
                      'application/yaml': ['.yaml', '.yml'],
                      'application/json': ['.json'],
                    },
                  }}
                  isRequired
                />
                {fileError && <Alert variant="danger" isInline isPlain title={fileError} />}
              </FormGroup>

              <FormGroup label={t('import.mode')} role="radiogroup" fieldId="import-mode-merge">
                <Radio
                  id="import-mode-merge"
                  name="import-mode"
                  label={t('import.modeMerge')}
                  description={t('import.modeMergeHint')}
                  isChecked={mode === ModelImportMode.MERGE}
                  onChange={() => setMode(ModelImportMode.MERGE)}
                />
                <Radio
                  id="import-mode-replace-all"
                  name="import-mode"
                  label={t('import.modeReplaceAll')}
                  description={t('import.modeReplaceAllHint')}
                  isChecked={mode === ModelImportMode.REPLACE_ALL}
                  onChange={() => setMode(ModelImportMode.REPLACE_ALL)}
                />
              </FormGroup>

              {mode === ModelImportMode.MERGE && (
                <FormGroup fieldId="import-replace-existing">
                  <Checkbox
                    id="import-replace-existing"
                    label={t('import.replaceExisting')}
                    description={t('import.replaceExistingHint')}
                    isChecked={onExisting === ModelImportExistingPolicy.REPLACE}
                    onChange={(_event, checked) =>
                      setOnExisting(
                        checked
                          ? ModelImportExistingPolicy.REPLACE
                          : ModelImportExistingPolicy.KEEP,
                      )
                    }
                  />
                </FormGroup>
              )}

              {destructive && (
                <>
                  <Alert
                    variant={mode === ModelImportMode.REPLACE_ALL ? 'warning' : 'danger'}
                    isInline
                    title={
                      mode === ModelImportMode.REPLACE_ALL
                        ? t('import.warningReplaceAll')
                        : t('import.warningMergeReplace')
                    }
                  />
                  <Checkbox
                    id="import-confirm-destructive"
                    label={t('import.confirmDestructive')}
                    isChecked={destructiveAcknowledged}
                    onChange={(_event, checked) => setDestructiveAcknowledged(checked)}
                  />
                </>
              )}
            </Form>

            {submitError && (
              <Alert variant="danger" isInline title={t('import.failed')}>
                <div>{submitError.message}</div>
                {blockers && blockers.length > 0 && (
                  <>
                    <div>{t('import.blockedTitle')}</div>
                    <ul>
                      {blockers.map((blocker, index) => (
                        <li key={`${blocker.modelName ?? 'blocker'}-${index}`}>
                          {blocker.modelName} — {blocker.reason}
                        </li>
                      ))}
                    </ul>
                  </>
                )}
                {entryErrors && entryErrors.length > 0 && (
                  <>
                    <div>{t('import.errorsTitle')}</div>
                    <ul>
                      {entryErrors.map((error, index) => (
                        <li key={`error-${index}`}>
                          {error.index}: {error.field ?? ''} {error.message}
                        </li>
                      ))}
                    </ul>
                  </>
                )}
              </Alert>
            )}
          </ModalBody>
          <ModalFooter>
            <Button
              variant="danger"
              onClick={handleSubmit}
              isLoading={startImport.isPending}
              isDisabled={!canSubmit}
            >
              {t('import.start')}
            </Button>
            <Button variant="link" onClick={handleClose}>
              {t('common:actions.cancel')}
            </Button>
          </ModalFooter>
        </>
      )}
    </Modal>
  );
}

function ImportProgressView({
  status,
  onClose,
  closeDisabled,
}: {
  status: ModelImportStatus;
  onClose: () => void;
  closeDisabled: boolean;
}) {
  const { t } = useTranslation('models');
  const operations = status.operations;
  const settled = operations.filter((op) => isSettled(op.state)).length;
  const percent =
    operations.length === 0
      ? TERMINAL_IMPORT_STATES.has(status.state)
        ? 100
        : 0
      : Math.round((settled / operations.length) * 100);
  const failed = status.summary.delete.failed + status.summary.create.failed;
  const stateKey = `import.states.import${status.state.charAt(0)}${status.state.slice(1).toLowerCase()}`;

  return (
    <>
      <ModalBody>
        {TERMINAL_IMPORT_STATES.has(status.state) && (
          <Content component="h2" style={{ marginBottom: 'var(--pf-t--global--spacer--sm)' }}>
            {t('import.resultTitle')}
          </Content>
        )}
        <Label color={IMPORT_STATE_COLORS[status.state] ?? 'grey'}>{t(stateKey)}</Label>
        <Progress
          title={t('import.progress')}
          value={percent}
          aria-label={t('import.progress')}
          style={{ marginTop: 'var(--pf-t--global--spacer--md)' }}
        />
        <Content component="p" style={{ marginTop: 'var(--pf-t--global--spacer--sm)' }}>
          {t('import.summary.deleted', { count: status.summary.delete.succeeded })}{' '}
          {t('import.summary.created', { count: status.summary.create.succeeded })}{' '}
          {t('import.summary.skipped', { count: status.summary.skip })}{' '}
          {t('import.summary.failed', { count: failed })}
        </Content>
        <Table aria-label={t('import.resultTitle')} variant="compact">
          <Thead>
            <Tr>
              <Th>{t('import.operations.modelName')}</Th>
              <Th>{t('import.operations.action')}</Th>
              <Th>{t('import.operations.state')}</Th>
            </Tr>
          </Thead>
          <Tbody>
            {operations.map((op, index) => (
              <Tr key={`${op.modelName}-${op.action}-${index}`}>
                <Td dataLabel={t('import.operations.modelName')}>{op.modelName}</Td>
                <Td dataLabel={t('import.operations.action')}>
                  {t(`import.actions.${op.action.toLowerCase()}`)}
                </Td>
                <Td dataLabel={t('import.operations.state')}>
                  {t(`import.states.${op.state.toLowerCase()}`)}
                  {op.message ? ` — ${op.message}` : ''}
                </Td>
              </Tr>
            ))}
          </Tbody>
        </Table>
      </ModalBody>
      <ModalFooter>
        {closeDisabled && <Content component="p">{t('import.running')}</Content>}
        <Button variant="link" onClick={onClose} isDisabled={closeDisabled}>
          {t('common:actions.close')}
        </Button>
      </ModalFooter>
    </>
  );
}
