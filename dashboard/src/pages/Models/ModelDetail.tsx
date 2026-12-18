import { useState, useEffect } from 'react';
import { useParams, useNavigate, Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import {
  PageSection,
  Content,
  Breadcrumb,
  BreadcrumbItem,
  Button,
  DescriptionList,
  DescriptionListGroup,
  DescriptionListTerm,
  DescriptionListDescription,
  Alert,
  AlertVariant,
  Progress,
  ExpandableSection,
  Modal,
  ModalVariant,
  ModalHeader,
  ModalBody,
  ModalFooter,
  Spinner,
  Flex,
  FlexItem,
  CodeBlock,
  CodeBlockAction,
  CodeBlockCode,
  ClipboardCopyButton,
  Title,
} from '@patternfly/react-core';
import { Table, Thead, Tbody, Tr, Th, Td } from '@patternfly/react-table';
import { LockIcon } from '@patternfly/react-icons';
import { ModelLifecycleState } from '@sardeenz/types';
import {
  useModel,
  useSleepModel,
  useWakeModel,
  useDeleteModel,
  useStopModel,
  useForceStopModel,
  useStartModel,
  useAddInstance,
  useDeleteInstance,
  useSleepInstance,
  useWakeInstance,
  useStartupLogSessions,
} from '../../hooks/useModels';
import { ApiError } from '../../api/client';
import { StateLabel } from '../../components/StateLabel';
import { DeployLogsModal } from '../../components/DeployLogsModal';
import { RuntimeLogsModal } from '../../components/RuntimeLogsModal';
import { formatBytes, formatRelativeTime, formatDateTime } from '../../utils/format';
import { api } from '../../api/client';
import type { ControlPlaneComponents } from '@sardeenz/types';
import { useAuth } from '../../contexts/AuthContext';
import { useConfig } from '../../hooks/useConfig';

type MemoryProfile = ControlPlaneComponents['schemas']['MemoryProfile'];
import { useCatalog } from '../../hooks/useCatalog';
import { buildChatCurl, buildV2InferCurl, runnerProtocol } from '../../utils/inference';
import { canDeleteModelDetail, canDeleteInstanceRow } from './deleteGating';
import { hasLiveRuntimeLogs } from './runtimeLogs';

export function ModelDetail() {
  const [measuredProfile, setMeasuredProfile] = useState<MemoryProfile | null>(null);
  const [measuredProfilePath, setMeasuredProfilePath] = useState<string | null>(null);
  const { t } = useTranslation('models');
  const { t: tCommon } = useTranslation('common');
  const { modelName } = useParams<{ modelName: string }>();
  const navigate = useNavigate();
  const { isAdmin } = useAuth();

  const { data: model, isLoading, error } = useModel(modelName ?? '');
  const { data: cfg } = useConfig();
  const { data: catalog } = useCatalog();
  const sleepModel = useSleepModel();
  const wakeModel = useWakeModel();
  const deleteModel = useDeleteModel();
  const stopModel = useStopModel();
  const forceStopModel = useForceStopModel();
  const startModel = useStartModel();
  const addInstance = useAddInstance();
  const deleteInstance = useDeleteInstance();
  const sleepInstance = useSleepInstance();
  const wakeInstance = useWakeInstance();
  const { data: startupLogSessions = [] } = useStartupLogSessions(modelName ?? '');

  useEffect(() => {
    const path = model?.modelPath;
    if (!path) {
      setMeasuredProfile(null);
      setMeasuredProfilePath(null);
      return;
    }
    // Clear stale profile from a previous model/path while the new lookup is in flight.
    setMeasuredProfile(null);
    setMeasuredProfilePath(null);
    let cancelled = false;
    void api.memoryProfiles.lookup(path).then(
      (res: { profile: ControlPlaneComponents['schemas']['MemoryProfile'] | null }) => {
        if (!cancelled) {
          setMeasuredProfile(res.profile);
          setMeasuredProfilePath(path);
        }
      },
      () => {
        if (!cancelled) {
          setMeasuredProfile(null);
          setMeasuredProfilePath(path);
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [model?.modelPath, modelName]);

  const [showSleepModal, setShowSleepModal] = useState(false);
  const [showDeleteModal, setShowDeleteModal] = useState(false);
  const [showStopModal, setShowStopModal] = useState(false);
  const [mutationError, setMutationError] = useState<string | null>(null);
  const [engineConfigExpanded, setEngineConfigExpanded] = useState(false);
  const [engineArgsExpanded, setEngineArgsExpanded] = useState(false);
  const [logsInstanceId, setLogsInstanceId] = useState<string | null>(null);
  const [runtimeLogsInstanceId, setRuntimeLogsInstanceId] = useState<string | null>(null);
  const [deleteInstanceId, setDeleteInstanceId] = useState<string | null>(null);
  const [curlCopied, setCurlCopied] = useState(false);

  const handleSleepConfirm = () => {
    if (!modelName) return;
    setMutationError(null);
    sleepModel.mutate(modelName, {
      onError: (err) => setMutationError(err instanceof Error ? err.message : 'Sleep failed'),
      onSettled: () => setShowSleepModal(false),
    });
  };

  const handleWake = () => {
    if (!modelName) return;
    setMutationError(null);
    wakeModel.mutate(modelName, {
      onError: (err) => setMutationError(err instanceof Error ? err.message : 'Wake failed'),
    });
  };

  const handleDeleteConfirm = () => {
    if (!modelName) return;
    setMutationError(null);
    deleteModel.mutate(
      { name: modelName },
      {
        onError: (err) => setMutationError(err instanceof Error ? err.message : 'Delete failed'),
        onSuccess: () => void navigate('/models'),
        onSettled: () => setShowDeleteModal(false),
      },
    );
  };

  const handleForceDeleteConfirm = () => {
    if (!modelName) return;
    setMutationError(null);
    deleteModel.mutate(
      { name: modelName, force: true },
      {
        onError: (err) =>
          setMutationError(err instanceof Error ? err.message : 'Force delete failed'),
        onSuccess: () => void navigate('/models'),
        onSettled: () => setShowDeleteModal(false),
      },
    );
  };

  const handleStart = () => {
    if (!modelName) return;
    setMutationError(null);
    startModel.mutate(modelName, {
      onError: (err) => setMutationError(err instanceof Error ? err.message : 'Start failed'),
    });
  };

  const handleStopConfirm = () => {
    if (!modelName) return;
    setMutationError(null);
    stopModel.mutate(modelName, {
      onError: (err) => setMutationError(err instanceof Error ? err.message : 'Stop failed'),
      onSettled: () => setShowStopModal(false),
    });
  };

  const handleForceStopConfirm = () => {
    if (!modelName) return;
    setMutationError(null);
    forceStopModel.mutate(modelName, {
      onError: (err) => setMutationError(err instanceof Error ? err.message : 'Force stop failed'),
      onSettled: () => setShowStopModal(false),
    });
  };

  const handleAddInstance = () => {
    if (!modelName) return;
    setMutationError(null);
    addInstance.mutate(modelName, {
      onError: (err) =>
        setMutationError(err instanceof Error ? err.message : 'Add instance failed'),
    });
  };

  const handleSleepInstance = (instanceId: string) => {
    if (!modelName) return;
    setMutationError(null);
    sleepInstance.mutate(
      { modelName, instanceId },
      {
        onError: (err) =>
          setMutationError(err instanceof Error ? err.message : 'Sleep instance failed'),
      },
    );
  };

  const handleWakeInstance = (instanceId: string) => {
    if (!modelName) return;
    setMutationError(null);
    wakeInstance.mutate(
      { modelName, instanceId },
      {
        onError: (err) =>
          setMutationError(err instanceof Error ? err.message : 'Wake instance failed'),
      },
    );
  };

  const handleDeleteInstanceConfirm = () => {
    if (!modelName || !deleteInstanceId) return;
    setMutationError(null);
    deleteInstance.mutate(
      { modelName, instanceId: deleteInstanceId },
      {
        onError: (err) =>
          setMutationError(err instanceof Error ? err.message : 'Delete instance failed'),
        onSettled: () => setDeleteInstanceId(null),
      },
    );
  };

  // Loading state
  if (isLoading) {
    return (
      <PageSection>
        <Spinner aria-label={t('detail.fields.state')} />
      </PageSection>
    );
  }

  // 404 state
  if (error instanceof ApiError && error.status === 404) {
    return (
      <PageSection>
        <Alert variant={AlertVariant.warning} title={t('detail.errors.notFound')} isInline>
          {t('detail.errors.notFoundBody', { modelName })}{' '}
          <Link to="/models">{t('detail.errors.backToModels')}</Link>
        </Alert>
      </PageSection>
    );
  }

  // Generic error state
  if (error || !model) {
    return (
      <PageSection>
        <Alert variant={AlertVariant.danger} title={t('detail.errors.failedToLoad')} isInline>
          {error instanceof Error ? error.message : 'Unknown error'}
        </Alert>
      </PageSection>
    );
  }

  const protocol = runnerProtocol(model.runnerType, catalog?.runners);

  const isActive = model.state === ModelLifecycleState.ACTIVE;
  const isSleeping = model.state === ModelLifecycleState.SLEEPING;
  const isError = model.state === ModelLifecycleState.ERROR;
  const isStarting = model.state === ModelLifecycleState.STARTING;
  const isStopped = model.state === ModelLifecycleState.STOPPED;

  // Placement/runtime fields (worker, endpoint, memory, progress, per-instance error) live on
  // each instance now (#120) — the model-level `state` above is the aggregate across them.
  const instances = model.instances ?? [];
  // Model-level Delete 409s if *any* instance is transient (the API rejects a mixed
  // ACTIVE+STARTING model even though its aggregate state is ACTIVE) — see #172.
  const canDeleteModel = canDeleteModelDetail(instances);
  const errorInstance = instances.find((i) => i.state === ModelLifecycleState.ERROR);
  const startingInstance = instances.find((i) => i.state === ModelLifecycleState.STARTING);

  const engineConfigJson = model.engineConfig ? JSON.stringify(model.engineConfig, null, 2) : null;
  const engineArgsText = model.engineArgs?.length ? model.engineArgs.join('\n') : null;

  return (
    <PageSection>
      {/* Breadcrumb */}
      <Breadcrumb style={{ marginBottom: 'var(--pf-t--global--spacer--md)' }}>
        <BreadcrumbItem>
          <Link to="/">{t('detail.breadcrumb.cluster')}</Link>
        </BreadcrumbItem>
        <BreadcrumbItem>
          <Link to="/models">{t('detail.breadcrumb.models')}</Link>
        </BreadcrumbItem>
        <BreadcrumbItem isActive>{model.modelName}</BreadcrumbItem>
      </Breadcrumb>

      {/* Header */}
      <Flex
        alignItems={{ default: 'alignItemsCenter' }}
        style={{ marginBottom: 'var(--pf-t--global--spacer--md)' }}
        gap={{ default: 'gapMd' }}
      >
        <FlexItem>
          <Title headingLevel="h1">{model.displayName ?? model.modelName}</Title>
          {model.displayName && (
            <div
              style={{
                fontSize: 'var(--pf-t--global--font--size--sm)',
                color: 'var(--pf-t--global--text--color--subtle)',
              }}
            >
              {model.modelName}
            </div>
          )}
        </FlexItem>
        <FlexItem>
          <StateLabel state={model.state} />
        </FlexItem>
        {isAdmin && (
          <FlexItem align={{ default: 'alignRight' }}>
            <Flex gap={{ default: 'gapSm' }}>
              {!isStopped && (
                <FlexItem>
                  <Button
                    variant="secondary"
                    onClick={handleAddInstance}
                    isLoading={addInstance.isPending}
                  >
                    {t('detail.addInstance.button')}
                  </Button>
                </FlexItem>
              )}
              {isActive && (
                <FlexItem>
                  <Button variant="secondary" onClick={() => setShowSleepModal(true)}>
                    {t('detail.sleep.button')}
                  </Button>
                </FlexItem>
              )}
              {(isSleeping || isError) && (
                <FlexItem>
                  <Button variant="primary" onClick={handleWake} isLoading={wakeModel.isPending}>
                    {t('detail.wake.button')}
                  </Button>
                </FlexItem>
              )}
              <FlexItem>
                <Button
                  variant="secondary"
                  isDisabled={!isStopped}
                  onClick={() =>
                    void navigate(`/models/${encodeURIComponent(modelName ?? '')}/edit`)
                  }
                >
                  {t('detail.edit.button')}
                </Button>
              </FlexItem>
              {isStopped && (
                <FlexItem>
                  <Button variant="primary" onClick={handleStart} isLoading={startModel.isPending}>
                    {t('detail.start.button')}
                  </Button>
                </FlexItem>
              )}
              {(isActive || isStarting || isSleeping || isError) && (
                <FlexItem>
                  <Button variant="secondary" onClick={() => setShowStopModal(true)}>
                    {t('detail.stop.button')}
                  </Button>
                </FlexItem>
              )}
              {canDeleteModel && (
                <FlexItem>
                  <Button variant="danger" onClick={() => setShowDeleteModal(true)}>
                    {t('detail.delete.button')}
                  </Button>
                </FlexItem>
              )}
            </Flex>
          </FlexItem>
        )}
      </Flex>

      {/* Mutation error */}
      {mutationError && (
        <Alert
          variant={AlertVariant.danger}
          title={t('detail.errors.actionFailed')}
          isInline
          actionClose={
            <Button
              variant="plain"
              onClick={() => setMutationError(null)}
              aria-label={t('detail.errors.actionFailed')}
            />
          }
          style={{ marginBottom: 'var(--pf-t--global--spacer--md)' }}
        >
          {mutationError}
        </Alert>
      )}

      {/* ERROR alert */}
      {isError && errorInstance?.errorMessage && (
        <Alert
          variant={AlertVariant.danger}
          title={t('detail.errors.modelError')}
          isInline
          style={{ marginBottom: 'var(--pf-t--global--spacer--md)' }}
          actionLinks={
            isAdmin ? (
              <Flex gap={{ default: 'gapSm' }}>
                <FlexItem>
                  <Button variant="secondary" onClick={handleWake} isLoading={wakeModel.isPending}>
                    {t('detail.wake.button')}
                  </Button>
                </FlexItem>
                {canDeleteModel && (
                  <FlexItem>
                    <Button variant="danger" onClick={() => setShowDeleteModal(true)}>
                      {t('detail.delete.button')}
                    </Button>
                  </FlexItem>
                )}
              </Flex>
            ) : undefined
          }
        >
          {errorInstance.errorMessage}
        </Alert>
      )}

      {/* STARTING progress (the starting instance's — with replicas, other instances may already
          be ACTIVE and serving) */}
      {isStarting && startingInstance?.progress && (
        <div style={{ marginBottom: 'var(--pf-t--global--spacer--md)' }}>
          <Progress
            aria-label={t('detail.fields.state')}
            value={startingInstance.progress.percentComplete ?? 0}
            title={
              startingInstance.progress.phase
                ? `${t('detail.progress.phasePrefix')}${startingInstance.progress.phase}`
                : tCommon('loading')
            }
          />
          {startingInstance.progress.message && (
            <Content
              component="small"
              style={{
                display: 'block',
                marginTop: 'var(--pf-t--global--spacer--sm)',
                color: 'var(--pf-t--global--text--color--subtle)',
              }}
            >
              {startingInstance.progress.message}
              {startingInstance.progress.estimatedRemainingSeconds != null &&
                t('detail.progress.remainingSeconds', {
                  seconds: startingInstance.progress.estimatedRemainingSeconds,
                })}
            </Content>
          )}
        </div>
      )}

      {/* Detail section */}
      <DescriptionList
        isHorizontal
        horizontalTermWidthModifier={{ default: '20ch' }}
        style={{ marginBottom: 'var(--pf-t--global--spacer--lg)' }}
      >
        {model.displayName && (
          <DescriptionListGroup>
            <DescriptionListTerm>{t('detail.fields.displayName')}</DescriptionListTerm>
            <DescriptionListDescription>{model.displayName}</DescriptionListDescription>
          </DescriptionListGroup>
        )}

        <DescriptionListGroup>
          <DescriptionListTerm>{t('detail.fields.state')}</DescriptionListTerm>
          <DescriptionListDescription>
            <StateLabel state={model.state} />
          </DescriptionListDescription>
        </DescriptionListGroup>

        <DescriptionListGroup>
          <DescriptionListTerm>{t('detail.fields.runnerType')}</DescriptionListTerm>
          <DescriptionListDescription>{model.runnerType}</DescriptionListDescription>
        </DescriptionListGroup>

        <DescriptionListGroup>
          <DescriptionListTerm>{t('detail.fields.modelPath')}</DescriptionListTerm>
          <DescriptionListDescription>
            <code style={{ fontFamily: 'var(--pf-t--global--font--family--mono)' }}>
              {model.modelPath}
            </code>
          </DescriptionListDescription>
        </DescriptionListGroup>

        {model.servedModelName && (
          <DescriptionListGroup>
            <DescriptionListTerm>{t('detail.fields.servedModelName')}</DescriptionListTerm>
            <DescriptionListDescription>
              <code style={{ fontFamily: 'var(--pf-t--global--font--family--mono)' }}>
                {model.servedModelName}
              </code>
            </DescriptionListDescription>
          </DescriptionListGroup>
        )}

        <DescriptionListGroup>
          <DescriptionListTerm>{t('detail.fields.requiredMemory')}</DescriptionListTerm>
          <DescriptionListDescription>
            {formatBytes(model.requiredMemory)}
          </DescriptionListDescription>
        </DescriptionListGroup>

        {measuredProfile && measuredProfilePath === model?.modelPath && (
          <DescriptionListGroup>
            <DescriptionListTerm>{t('detail.fields.measuredMemory')}</DescriptionListTerm>
            <DescriptionListDescription>
              {t('detail.fields.measuredMemoryValue', {
                bytes: formatBytes(measuredProfile.peakBytes),
                runnerType: measuredProfile.runnerType,
                deviceType: measuredProfile.deviceType,
                samples: measuredProfile.samples,
                date: new Date(measuredProfile.measuredAt).toLocaleDateString(),
              })}
            </DescriptionListDescription>
          </DescriptionListGroup>
        )}

        <DescriptionListGroup>
          <DescriptionListTerm>{t('detail.fields.deviceType')}</DescriptionListTerm>
          <DescriptionListDescription>{model.deviceType ?? '—'}</DescriptionListDescription>
        </DescriptionListGroup>

        <DescriptionListGroup>
          <DescriptionListTerm>{t('detail.fields.tensorParallel')}</DescriptionListTerm>
          <DescriptionListDescription>
            {model.tensorParallel != null ? model.tensorParallel : '—'}
          </DescriptionListDescription>
        </DescriptionListGroup>

        <DescriptionListGroup>
          <DescriptionListTerm>{t('detail.fields.runtimeModule')}</DescriptionListTerm>
          <DescriptionListDescription>{model.runtimeModule ?? '—'}</DescriptionListDescription>
        </DescriptionListGroup>

        <DescriptionListGroup>
          <DescriptionListTerm>{t('detail.fields.pinned')}</DescriptionListTerm>
          <DescriptionListDescription>
            {model.pinned ? (
              <Flex gap={{ default: 'gapXs' }} alignItems={{ default: 'alignItemsCenter' }}>
                <FlexItem>
                  <LockIcon aria-hidden />
                </FlexItem>
                <FlexItem>{t('detail.pinned.yes')}</FlexItem>
              </Flex>
            ) : (
              t('detail.pinned.no')
            )}
          </DescriptionListDescription>
        </DescriptionListGroup>

        <DescriptionListGroup>
          <DescriptionListTerm>{t('detail.fields.allowAutoMove')}</DescriptionListTerm>
          <DescriptionListDescription>
            {(model.allowAutoMove ?? true)
              ? t('detail.allowAutoMove.yes')
              : t('detail.allowAutoMove.no')}
          </DescriptionListDescription>
        </DescriptionListGroup>

        <DescriptionListGroup>
          <DescriptionListTerm>{t('detail.fields.lastInference')}</DescriptionListTerm>
          <DescriptionListDescription>
            {model.lastInferenceAt ? (
              <>
                {formatRelativeTime(model.lastInferenceAt)}{' '}
                <span style={{ color: 'var(--pf-t--global--text--color--subtle)' }}>
                  ({formatDateTime(model.lastInferenceAt)})
                </span>
              </>
            ) : (
              t('detail.neverInferred')
            )}
          </DescriptionListDescription>
        </DescriptionListGroup>

        <DescriptionListGroup>
          <DescriptionListTerm>{t('detail.fields.created')}</DescriptionListTerm>
          <DescriptionListDescription>{formatDateTime(model.createdAt)}</DescriptionListDescription>
        </DescriptionListGroup>
      </DescriptionList>

      {/* Per-model inference snippet: base URL from GET /api/config + the model's routing name
          (= modelName, what the proxy dispatches on). */}
      {cfg?.inferenceUrl && (
        <div style={{ marginBottom: 'var(--pf-t--global--spacer--lg)' }}>
          <Title
            headingLevel="h2"
            size="md"
            style={{ marginBottom: 'var(--pf-t--global--spacer--sm)' }}
          >
            {t('detail.inference.title')}
          </Title>
          <Content
            component="small"
            style={{ display: 'block', marginBottom: 'var(--pf-t--global--spacer--sm)' }}
          >
            {t(
              protocol === 'oip'
                ? 'detail.inference.descriptionOip'
                : 'detail.inference.description',
            )}
          </Content>
          <CodeBlock
            actions={
              <CodeBlockAction>
                <ClipboardCopyButton
                  id="model-curl-copy-button"
                  textId="model-curl-code-content"
                  aria-label={t('detail.inference.curlAria')}
                  onClick={() => {
                    const curl =
                      protocol === 'oip'
                        ? buildV2InferCurl(cfg.inferenceUrl, model.modelName)
                        : buildChatCurl(cfg.inferenceUrl, model.modelName);
                    void navigator.clipboard.writeText(curl);
                    setCurlCopied(true);
                  }}
                  exitDelay={curlCopied ? 1500 : 600}
                  onTooltipHidden={() => setCurlCopied(false)}
                >
                  {curlCopied ? t('detail.inference.curlCopied') : t('detail.inference.curlCopy')}
                </ClipboardCopyButton>
              </CodeBlockAction>
            }
          >
            <CodeBlockCode id="model-curl-code-content">
              {protocol === 'oip'
                ? buildV2InferCurl(cfg.inferenceUrl, model.modelName)
                : buildChatCurl(cfg.inferenceUrl, model.modelName)}
            </CodeBlockCode>
          </CodeBlock>
        </div>
      )}

      {/* Instances table (#120): each row is one runtime replica of this model — its own
          placement, endpoint, and lifecycle state. The model-level `state` above is the
          aggregate across these rows. */}
      <div style={{ marginBottom: 'var(--pf-t--global--spacer--lg)' }}>
        <Title
          headingLevel="h2"
          size="md"
          style={{ marginBottom: 'var(--pf-t--global--spacer--sm)' }}
        >
          {t('detail.instances.title')}
        </Title>
        {instances.length === 0 ? (
          <Content component="small">{t('detail.instances.empty')}</Content>
        ) : (
          <Table aria-label={t('detail.instances.title')} variant="compact">
            <Thead>
              <Tr>
                <Th>{t('detail.instances.columns.instanceId')}</Th>
                <Th>{t('detail.instances.columns.state')}</Th>
                <Th>{t('detail.instances.columns.worker')}</Th>
                <Th>{t('detail.instances.columns.memory')}</Th>
                <Th>{t('detail.instances.columns.endpoint')}</Th>
                <Th>{t('detail.instances.columns.created')}</Th>
                <Th>{t('detail.instances.columns.logs')}</Th>
                {isAdmin && (
                  <Th aria-label={t('detail.instances.columns.actions')}>
                    <span className="pf-v6-screen-reader">
                      {t('detail.instances.columns.actions')}
                    </span>
                  </Th>
                )}
              </Tr>
            </Thead>
            <Tbody>
              {instances.map((instance) => {
                const instanceEndpointText =
                  instance.runnerEndpoint?.host && instance.runnerEndpoint.port
                    ? `${instance.runnerEndpoint.host}:${instance.runnerEndpoint.port}`
                    : (instance.runnerEndpoint?.host ?? '—');
                const canSleep = instance.state === ModelLifecycleState.ACTIVE;
                const canWake = instance.state === ModelLifecycleState.SLEEPING;
                const canDeleteInstance = canDeleteInstanceRow(instance.state);

                return (
                  <Tr key={instance.instanceId}>
                    <Td dataLabel={t('detail.instances.columns.instanceId')}>
                      <code style={{ fontFamily: 'var(--pf-t--global--font--family--mono)' }}>
                        {instance.instanceId}
                      </code>
                    </Td>
                    <Td dataLabel={t('detail.instances.columns.state')}>
                      <StateLabel state={instance.state} isCompact />
                    </Td>
                    <Td dataLabel={t('detail.instances.columns.worker')}>
                      {instance.workerId ? (
                        <Link to={`/workers/${encodeURIComponent(instance.workerId)}`}>
                          {instance.workerId}
                        </Link>
                      ) : (
                        '—'
                      )}
                    </Td>
                    <Td dataLabel={t('detail.instances.columns.memory')}>
                      {instance.currentMemory != null ? formatBytes(instance.currentMemory) : '—'}
                    </Td>
                    <Td dataLabel={t('detail.instances.columns.endpoint')}>
                      {instanceEndpointText}
                    </Td>
                    <Td dataLabel={t('detail.instances.columns.created')}>
                      {instance.createdAt ? formatDateTime(instance.createdAt) : '—'}
                    </Td>
                    <Td dataLabel={t('detail.instances.columns.logs')}>
                      <Flex
                        direction={{ default: 'column' }}
                        gap={{ default: 'gapXs' }}
                        alignItems={{ default: 'alignItemsFlexStart' }}
                      >
                        <FlexItem>
                          <Button
                            variant="link"
                            isInline
                            onClick={() => setLogsInstanceId(instance.instanceId)}
                          >
                            {t('detail.viewLogs.button')}
                          </Button>
                        </FlexItem>
                        {hasLiveRuntimeLogs(instance) && (
                          <FlexItem>
                            <Button
                              variant="link"
                              isInline
                              onClick={() => setRuntimeLogsInstanceId(instance.instanceId)}
                            >
                              {t('detail.liveLogs.button')}
                            </Button>
                          </FlexItem>
                        )}
                      </Flex>
                    </Td>
                    {isAdmin && (
                      <Td dataLabel={t('detail.instances.columns.actions')} isActionCell>
                        <Flex gap={{ default: 'gapSm' }}>
                          {canSleep && (
                            <FlexItem>
                              <Button
                                variant="secondary"
                                onClick={() => handleSleepInstance(instance.instanceId)}
                                isLoading={
                                  sleepInstance.isPending &&
                                  sleepInstance.variables?.instanceId === instance.instanceId
                                }
                              >
                                {t('detail.instance.sleep.button')}
                              </Button>
                            </FlexItem>
                          )}
                          {canWake && (
                            <FlexItem>
                              <Button
                                variant="primary"
                                onClick={() => handleWakeInstance(instance.instanceId)}
                                isLoading={
                                  wakeInstance.isPending &&
                                  wakeInstance.variables?.instanceId === instance.instanceId
                                }
                              >
                                {t('detail.instance.wake.button')}
                              </Button>
                            </FlexItem>
                          )}
                          {canDeleteInstance && (
                            <FlexItem>
                              <Button
                                variant="danger"
                                onClick={() => setDeleteInstanceId(instance.instanceId)}
                              >
                                {t('detail.instance.delete.button')}
                              </Button>
                            </FlexItem>
                          )}
                        </Flex>
                      </Td>
                    )}
                  </Tr>
                );
              })}
            </Tbody>
          </Table>
        )}
      </div>

      {startupLogSessions.some(
        (session) => !instances.some((instance) => instance.instanceId === session.instanceId),
      ) && (
        <div style={{ marginBottom: 'var(--pf-t--global--spacer--lg)' }}>
          <Title
            headingLevel="h2"
            size="md"
            style={{ marginBottom: 'var(--pf-t--global--spacer--sm)' }}
          >
            {t('detail.startupHistory.title')}
          </Title>
          <Table aria-label={t('detail.startupHistory.title')} variant="compact">
            <Thead>
              <Tr>
                <Th>{t('detail.instances.columns.instanceId')}</Th>
                <Th>{t('detail.startupHistory.outcome')}</Th>
                <Th>{t('detail.instances.columns.worker')}</Th>
                <Th>{t('detail.instances.columns.created')}</Th>
                <Th>{t('detail.instances.columns.startupLogs')}</Th>
              </Tr>
            </Thead>
            <Tbody>
              {startupLogSessions
                .filter(
                  (session) =>
                    !instances.some((instance) => instance.instanceId === session.instanceId),
                )
                .map((session) => (
                  <Tr key={session.instanceId}>
                    <Td>
                      <code>{session.instanceId}</code>
                    </Td>
                    <Td>{t(`detail.startupHistory.outcomes.${session.outcome}`)}</Td>
                    <Td>{session.workerId}</Td>
                    <Td>{formatDateTime(session.startedAt)}</Td>
                    <Td>
                      <Button
                        variant="link"
                        isInline
                        onClick={() => setLogsInstanceId(session.instanceId)}
                      >
                        {t('detail.viewLogs.button')}
                      </Button>
                    </Td>
                  </Tr>
                ))}
            </Tbody>
          </Table>
        </div>
      )}

      {/* Engine config expandable */}
      {engineConfigJson && (
        <ExpandableSection
          toggleText={
            engineConfigExpanded ? t('detail.engineConfig.hide') : t('detail.engineConfig.show')
          }
          isExpanded={engineConfigExpanded}
          onToggle={(_ev, expanded) => setEngineConfigExpanded(expanded)}
          style={{ marginBottom: 'var(--pf-t--global--spacer--md)' }}
        >
          <CodeBlock>
            <CodeBlockCode>{engineConfigJson}</CodeBlockCode>
          </CodeBlock>
        </ExpandableSection>
      )}

      {/* Engine args expandable */}
      {engineArgsText && (
        <ExpandableSection
          toggleText={
            engineArgsExpanded ? t('detail.engineArgs.hide') : t('detail.engineArgs.show')
          }
          isExpanded={engineArgsExpanded}
          onToggle={(_ev, expanded) => setEngineArgsExpanded(expanded)}
          style={{ marginBottom: 'var(--pf-t--global--spacer--md)' }}
        >
          <CodeBlock>
            <CodeBlockCode>{engineArgsText}</CodeBlockCode>
          </CodeBlock>
        </ExpandableSection>
      )}

      {/* Sleep confirmation modal */}
      <Modal
        variant={ModalVariant.small}
        isOpen={showSleepModal}
        onClose={() => setShowSleepModal(false)}
        aria-label={t('detail.sleep.confirmTitle')}
      >
        <ModalHeader title={t('detail.sleep.confirmTitle')} titleIconVariant="warning" />
        <ModalBody>{t('detail.sleep.confirmBody', { modelName: model.modelName })}</ModalBody>
        <ModalFooter>
          <Button variant="primary" onClick={handleSleepConfirm} isLoading={sleepModel.isPending}>
            {t('detail.sleep.button')}
          </Button>
          <Button variant="link" onClick={() => setShowSleepModal(false)}>
            {tCommon('actions.cancel')}
          </Button>
        </ModalFooter>
      </Modal>

      {/* Stop confirmation modal */}
      <Modal
        variant={ModalVariant.small}
        isOpen={showStopModal}
        onClose={() => setShowStopModal(false)}
        aria-label={t('detail.stop.confirmTitle')}
      >
        <ModalHeader title={t('detail.stop.confirmTitle')} titleIconVariant="warning" />
        <ModalBody>{t('detail.stop.confirmBody', { modelName: model.modelName })}</ModalBody>
        <ModalFooter>
          <Button variant="primary" onClick={handleStopConfirm} isLoading={stopModel.isPending}>
            {t('detail.stop.button')}
          </Button>
          {isError && (
            <Button
              variant="danger"
              onClick={handleForceStopConfirm}
              isLoading={forceStopModel.isPending}
            >
              {t('detail.stop.forceButton')}
            </Button>
          )}
          <Button variant="link" onClick={() => setShowStopModal(false)}>
            {tCommon('actions.cancel')}
          </Button>
        </ModalFooter>
      </Modal>

      {/* Delete confirmation modal */}
      <Modal
        variant={ModalVariant.small}
        isOpen={showDeleteModal}
        onClose={() => setShowDeleteModal(false)}
        aria-label={t('detail.delete.confirmTitle')}
      >
        <ModalHeader title={t('detail.delete.confirmTitle')} titleIconVariant="danger" />
        <ModalBody>{t('detail.delete.confirmBody', { modelName: model.modelName })}</ModalBody>
        <ModalFooter>
          <Button variant="danger" onClick={handleDeleteConfirm} isLoading={deleteModel.isPending}>
            {t('detail.delete.button')}
          </Button>
          {model.state === ModelLifecycleState.ERROR && (
            <Button
              variant="danger"
              onClick={handleForceDeleteConfirm}
              isLoading={deleteModel.isPending}
            >
              {t('detail.delete.forceButton')}
            </Button>
          )}
          <Button variant="link" onClick={() => setShowDeleteModal(false)}>
            {tCommon('actions.cancel')}
          </Button>
        </ModalFooter>
      </Modal>

      {/* Delete instance confirmation modal */}
      <Modal
        variant={ModalVariant.small}
        isOpen={deleteInstanceId !== null}
        onClose={() => setDeleteInstanceId(null)}
        aria-label={t('detail.instance.delete.confirmTitle')}
      >
        <ModalHeader title={t('detail.instance.delete.confirmTitle')} titleIconVariant="danger" />
        <ModalBody>
          {t('detail.instance.delete.confirmBody', { instanceId: deleteInstanceId })}
        </ModalBody>
        <ModalFooter>
          <Button
            variant="danger"
            onClick={handleDeleteInstanceConfirm}
            isLoading={deleteInstance.isPending}
          >
            {t('detail.instance.delete.button')}
          </Button>
          <Button variant="link" onClick={() => setDeleteInstanceId(null)}>
            {tCommon('actions.cancel')}
          </Button>
        </ModalFooter>
      </Modal>

      {/* Live runtime output (#437) */}
      {runtimeLogsInstanceId && (
        <RuntimeLogsModal
          modelName={model.modelName}
          instanceId={runtimeLogsInstanceId}
          isOpen={runtimeLogsInstanceId !== null}
          onClose={() => setRuntimeLogsInstanceId(null)}
        />
      )}

      {/* Startup logs modal */}
      {logsInstanceId && (
        <DeployLogsModal
          modelName={model.modelName}
          instanceId={logsInstanceId}
          isOpen={logsInstanceId !== null}
          onClose={() => setLogsInstanceId(null)}
        />
      )}
    </PageSection>
  );
}
