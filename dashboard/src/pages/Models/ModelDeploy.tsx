import { useMemo, useState, useEffect } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { CatalogItemState, ModelLifecycleState } from '@sardeenz/types';
import {
  PageSection,
  Content,
  Form,
  FormGroup,
  FormHelperText,
  TextInput,
  TextArea,
  FormSelect,
  FormSelectOption,
  InputGroup,
  InputGroupItem,
  Switch,
  ActionGroup,
  Button,
  Alert,
  AlertVariant,
  Card,
  CardBody,
  HelperText,
  HelperTextItem,
  Spinner,
} from '@patternfly/react-core';
import { useDeployModel, useModel, useUpdateModel } from '../../hooks/useModels';
import { useCatalog } from '../../hooks/useCatalog';
import { api } from '../../api/client';
import type { ControlPlaneComponents } from '@sardeenz/types';
import { formatBytes } from '../../utils/format';

type MemoryProfile = ControlPlaneComponents['schemas']['MemoryProfile'];

import {
  useRunnerTypes,
  useWorkerCapabilities,
  computeDeviceOptions,
  reconcileRunnerType,
  reconcileDeviceType,
} from '../../hooks/useWorkers';
import { WeightsBrowserModal } from './WeightsBrowserModal';
import { DeployLogsModal } from '../../components/DeployLogsModal';
import type { ModelConfigurationUpdateRequest, ModelDeploymentRequest } from '../../api/client';
import { parseEngineArgs } from '../../utils/engineArgs';

const GIB = 1024 ** 3;

// Mirrors the runtimeModule pattern in the control-plane/worker contracts (it becomes a SIF
// filename segment: /modules/<runtimeModule>.sif).
const RUNTIME_MODULE_PATTERN = /^[A-Za-z0-9_.-]+$/;

// Shared with the configuration-name alphabet (ADR-020): one already-safe alphabet is simpler
// to reason about than two, even though servedModelName only ever lands in launcher argv.
const SERVED_MODEL_NAME_PATTERN = /^[A-Za-z0-9._/-]{1,200}$/;

interface FormState {
  displayName: string;
  modelName: string;
  runnerType: string;
  modelPath: string;
  requiredMemoryGib: string;
  deviceType: string;
  tensorParallel: string;
  runtimeModule: string;
  pinned: boolean;
  allowCoLocation: boolean;
  allowAutoMove: boolean;
  allowUnsafeWeights: boolean;
  engineArgs: string;
  servedModelName: string;
}

interface FormErrors {
  displayName?: string;
  modelName?: string;
  runnerType?: string;
  modelPath?: string;
  requiredMemoryGib?: string;
  tensorParallel?: string;
  runtimeModule?: string;
  engineArgs?: string;
  servedModelName?: string;
}

function validate(form: FormState, t: TFunction<'models'>): FormErrors {
  const errors: FormErrors = {};

  const dn = form.displayName.trim();
  if (dn && dn.length > 200) {
    errors.displayName = t('deploy.validation.displayNameLength');
  }

  if (!form.modelName.trim()) {
    errors.modelName = t('deploy.validation.modelNameRequired');
  }

  if (!form.runnerType) {
    errors.runnerType = t('deploy.validation.runnerTypeRequired');
  }

  if (!form.modelPath.trim()) {
    errors.modelPath = t('deploy.validation.modelPathRequired');
  } else if (!form.modelPath.startsWith('/')) {
    errors.modelPath = t('deploy.validation.modelPathStartsWithSlash');
  }

  const mem = parseFloat(form.requiredMemoryGib);
  if (!form.requiredMemoryGib.trim() || isNaN(mem) || mem <= 0) {
    errors.requiredMemoryGib = t('deploy.validation.requiredMemoryPositive');
  }

  const tp = parseInt(form.tensorParallel, 10);
  if (isNaN(tp) || tp < 1) {
    errors.tensorParallel = t('deploy.validation.tensorParallelMin');
  }

  if (!form.runtimeModule.trim()) {
    errors.runtimeModule = t('deploy.validation.runtimeModuleRequired');
  } else if (!RUNTIME_MODULE_PATTERN.test(form.runtimeModule.trim())) {
    errors.runtimeModule = t('deploy.validation.runtimeModulePattern');
  }

  if (form.servedModelName.trim() && !SERVED_MODEL_NAME_PATTERN.test(form.servedModelName.trim())) {
    errors.servedModelName = t('deploy.validation.servedModelNamePattern');
  }

  if (form.engineArgs.trim()) {
    const result = parseEngineArgs(form.engineArgs);
    if (!result.ok) {
      errors.engineArgs =
        result.kind === 'prefix'
          ? t('deploy.validation.engineArgsFlagPrefix', {
              line: result.line,
              content: result.content,
            })
          : result.abbreviates
            ? t('deploy.validation.engineArgsAbbreviatesReserved', {
                flag: result.flag,
                reserved: result.abbreviates,
              })
            : t('deploy.validation.engineArgsReserved', { flag: result.flag });
    }
  }

  return errors;
}

interface FieldHelperProps {
  hint?: string;
  error?: string;
  showError: boolean;
  fieldId: string;
}

function FieldHelper({ hint, error, showError, fieldId }: FieldHelperProps) {
  const hasError = showError && !!error;
  if (!hint && !hasError) return null;
  return (
    <FormHelperText>
      <HelperText>
        {hasError ? (
          <HelperTextItem id={`${fieldId}-helper`} variant="error">
            {error}
          </HelperTextItem>
        ) : hint ? (
          <HelperTextItem id={`${fieldId}-helper`}>{hint}</HelperTextItem>
        ) : null}
      </HelperText>
    </FormHelperText>
  );
}

export function ModelDeploy({ edit = false }: { edit?: boolean }) {
  const { t } = useTranslation('models');
  const { t: tCommon } = useTranslation('common');
  const navigate = useNavigate();
  const { modelName: routeModelName } = useParams<{ modelName: string }>();
  const deployModel = useDeployModel();
  const updateModel = useUpdateModel();
  const storedModel = useModel(edit ? (routeModelName ?? '') : '');
  const { data: catalog } = useCatalog();
  const { options: runnerOptions, isFallback: runnerFallback } = useRunnerTypes();
  const { capabilities } = useWorkerCapabilities();

  const [form, setForm] = useState<FormState>({
    displayName: '',
    modelName: '',
    runnerType: 'vllm',
    modelPath: '',
    requiredMemoryGib: '',
    deviceType: '',
    tensorParallel: '1',
    runtimeModule: '',
    pinned: false,
    allowCoLocation: false,
    allowAutoMove: true,
    allowUnsafeWeights: false,
    engineArgs: '',
    servedModelName: '',
  });

  const [errors, setErrors] = useState<FormErrors>({});
  const [submitted, setSubmitted] = useState(false);
  const [browseOpen, setBrowseOpen] = useState(false);
  const [logsModalModelName, setLogsModalModelName] = useState<string | null>(null);
  const [logsModalInstanceId, setLogsModalInstanceId] = useState<string | null>(null);
  const [editInitialized, setEditInitialized] = useState(false);
  const [measuredProfile, setMeasuredProfile] = useState<MemoryProfile | null>(null);
  const [measuredProfilePath, setMeasuredProfilePath] = useState<string | null>(null);

  useEffect(() => {
    const path = form.modelPath.trim();
    if (!path || !path.startsWith('/')) {
      setMeasuredProfile(null);
      setMeasuredProfilePath(null);
      return;
    }
    // Clear stale profile from a previous path while the debounced lookup for the new path is pending.
    setMeasuredProfile(null);
    setMeasuredProfilePath(null);
    let cancelled = false;
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const res = await api.memoryProfiles.lookup(path);
          if (!cancelled) {
            setMeasuredProfile(res.profile);
            setMeasuredProfilePath(path);
          }
        } catch {
          if (!cancelled) {
            setMeasuredProfile(null);
            setMeasuredProfilePath(path);
          }
        }
      })();
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [form.modelPath]);

  // Runtime modules that are both installed (IMPORTED) and built for the selected runner. The
  // catalog entry's sifName is the runtimeModule value (→ /modules/<sifName>.sif).
  const availableModules = useMemo(
    () =>
      (catalog?.runners ?? [])
        .filter(
          (item) =>
            item.entry.runnerType === form.runnerType &&
            item.status.state === CatalogItemState.IMPORTED,
        )
        .map((item) => item.entry),
    [catalog, form.runnerType],
  );

  const deviceOptions = useMemo(
    () =>
      computeDeviceOptions(capabilities, form.runnerType, t('deploy.fields.deviceTypeAny')).options,
    [capabilities, form.runnerType, t],
  );
  const formRunnerOptions = useMemo(() => {
    if (!edit || runnerOptions.some((option) => option.value === form.runnerType)) {
      return runnerOptions;
    }
    return [...runnerOptions, { value: form.runnerType, label: form.runnerType }];
  }, [edit, form.runnerType, runnerOptions]);

  // Reconcile the default/selected runnerType against live options so the form never
  // submits a runner no worker can serve. Guarded: leaves a still-valid choice intact.
  useEffect(() => {
    if (edit) return;
    setForm((prev) => {
      const next = reconcileRunnerType(prev.runnerType, runnerOptions);
      if (next === prev.runnerType) return prev;
      // Runner changed → its runtimeModule selection is no longer valid (modules are
      // runner-specific), mirroring the reset in `set()` for manual runner changes. Same
      // for deviceType: recompute the new runner's device options and drop the selection
      // if it no longer applies (e.g. was 'CUDA', new runner is CPU-only).
      const nextDeviceOptions = computeDeviceOptions(
        capabilities,
        next,
        t('deploy.fields.deviceTypeAny'),
      ).options;
      return {
        ...prev,
        runnerType: next,
        runtimeModule: '',
        deviceType: reconcileDeviceType(prev.deviceType, nextDeviceOptions),
      };
    });
  }, [edit, runnerOptions, capabilities, t]);

  useEffect(() => {
    if (!edit || editInitialized || !storedModel.data) return;
    const model = storedModel.data;
    setForm({
      displayName: model.displayName ?? '',
      modelName: model.modelName,
      runnerType: model.runnerType,
      modelPath: model.modelPath,
      requiredMemoryGib: String(model.requiredMemory / GIB),
      deviceType: model.deviceType ?? '',
      tensorParallel: String(model.tensorParallel ?? 1),
      runtimeModule: model.runtimeModule ?? '',
      pinned: model.pinned ?? false,
      allowCoLocation: model.allowCoLocation ?? false,
      allowAutoMove: model.allowAutoMove ?? true,
      allowUnsafeWeights: model.allowUnsafeWeights ?? false,
      engineArgs: model.engineArgs?.join('\n') ?? '',
      servedModelName: model.servedModelName ?? '',
    });
    setEditInitialized(true);
  }, [edit, editInitialized, storedModel.data]);

  const set = <K extends keyof FormState>(field: K, value: FormState[K]) => {
    const updated = { ...form, [field]: value };
    // Modules and deviceType are runner-specific, so a runner change invalidates
    // selections that don't apply to the new runner.
    if (field === 'runnerType') {
      updated.runtimeModule = '';
      const nextDeviceOptions = computeDeviceOptions(
        capabilities,
        value as FormState['runnerType'],
        t('deploy.fields.deviceTypeAny'),
      ).options;
      updated.deviceType = reconcileDeviceType(form.deviceType, nextDeviceOptions);
    }
    setForm(updated);
    if (submitted) {
      setErrors(validate(updated, t));
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitted(true);
    const errs = validate(form, t);
    setErrors(errs);
    if (Object.keys(errs).length > 0) return;

    const configuration: ModelConfigurationUpdateRequest = {
      runnerType: form.runnerType,
      modelPath: form.modelPath.trim(),
      requiredMemory: Math.round(parseFloat(form.requiredMemoryGib) * GIB),
      tensorParallel: parseInt(form.tensorParallel, 10),
      allowCoLocation: form.allowCoLocation,
      allowAutoMove: form.allowAutoMove,
      allowUnsafeWeights: form.allowUnsafeWeights,
      pinned: form.pinned,
    };

    if (form.displayName.trim()) {
      configuration.displayName = form.displayName.trim();
    }

    if (form.deviceType) {
      configuration.deviceType = form.deviceType;
    }

    if (form.runtimeModule.trim()) {
      configuration.runtimeModule = form.runtimeModule.trim();
    }

    if (form.servedModelName.trim()) {
      configuration.servedModelName = form.servedModelName.trim();
    }

    if (form.engineArgs.trim()) {
      const result = parseEngineArgs(form.engineArgs);
      // validate() already blocked submit on !result.ok; only push a non-empty parsed array.
      if (result.ok && result.args.length > 0) {
        configuration.engineArgs = result.args;
      }
    }

    if (edit && storedModel.data?.engineConfig) {
      configuration.engineConfig = storedModel.data.engineConfig;
    }

    if (edit && routeModelName) {
      updateModel.mutate(
        { name: routeModelName, body: configuration },
        { onSuccess: () => void navigate(`/models/${encodeURIComponent(routeModelName)}`) },
      );
      return;
    }

    const body: ModelDeploymentRequest = {
      ...configuration,
      modelName: form.modelName.trim(),
      // Optional on the update type, required on the generated deploy type; the form always sets it.
      allowAutoMove: configuration.allowAutoMove ?? true,
    };

    deployModel.mutate(body, {
      onSuccess: (response) => {
        setLogsModalModelName(body.modelName);
        setLogsModalInstanceId(response.instanceId);
      },
    });
  };

  if (edit && storedModel.isLoading) {
    return <Spinner aria-label={tCommon('loading')} />;
  }

  if (edit && (storedModel.error || !storedModel.data)) {
    return (
      <PageSection>
        <Alert variant={AlertVariant.danger} title={t('edit.errors.failedToLoad')} isInline>
          {storedModel.error instanceof Error
            ? storedModel.error.message
            : tCommon('errors.unexpected')}
        </Alert>
      </PageSection>
    );
  }

  if (edit && storedModel.data?.state !== ModelLifecycleState.STOPPED) {
    return (
      <PageSection>
        <Alert variant={AlertVariant.warning} title={t('edit.errors.mustBeStopped')} isInline />
      </PageSection>
    );
  }

  const closeLogsModal = () => {
    const deployedModelName = logsModalModelName;
    setLogsModalModelName(null);
    setLogsModalInstanceId(null);
    if (deployedModelName) {
      void navigate(`/models/${encodeURIComponent(deployedModelName)}`);
    }
  };

  return (
    <PageSection>
      <Content>
        <h1>{edit ? t('edit.title') : t('deploy.title')}</h1>
      </Content>

      <Card style={{ maxWidth: '720px' }}>
        <CardBody>
          {(deployModel.isError || updateModel.isError) && (
            <Alert
              variant={AlertVariant.danger}
              title={edit ? t('edit.errors.updateFailed') : t('deploy.errors.deploymentFailed')}
              isInline
              style={{ marginBottom: 'var(--pf-t--global--spacer--md)' }}
            >
              {edit
                ? updateModel.error instanceof Error
                  ? updateModel.error.message
                  : tCommon('errors.unexpected')
                : deployModel.error instanceof Error
                  ? deployModel.error.message
                  : tCommon('errors.unexpected')}
            </Alert>
          )}

          <Form onSubmit={handleSubmit} noValidate>
            {/* General fields first, then the runner section (runner type + runner-specific
                fields) below (lead's explicit ordering for #154 increment 2). */}
            <FormGroup label={t('deploy.fields.displayName')} fieldId="display-name">
              <TextInput
                id="display-name"
                value={form.displayName}
                onChange={(_ev, val) => set('displayName', val)}
                aria-invalid={submitted && !!errors.displayName}
                aria-describedby="display-name-helper"
                placeholder="Qwen test 1"
              />
              <FieldHelper
                hint={t('deploy.hints.displayName')}
                error={errors.displayName}
                showError={submitted}
                fieldId="display-name"
              />
            </FormGroup>

            <FormGroup label={t('deploy.fields.modelName')} isRequired fieldId="model-name">
              <TextInput
                id="model-name"
                value={form.modelName}
                onChange={(_ev, val) => set('modelName', val)}
                isRequired
                aria-invalid={submitted && !!errors.modelName}
                aria-describedby="model-name-helper"
                placeholder="meta-llama/Llama-3.1-8B-Instruct"
                isDisabled={edit}
              />
              <FieldHelper
                hint={t('deploy.hints.modelName')}
                error={errors.modelName}
                showError={submitted}
                fieldId="model-name"
              />
            </FormGroup>

            <FormGroup label={t('deploy.fields.modelPath')} isRequired fieldId="model-path">
              <InputGroup>
                <InputGroupItem isFill>
                  <TextInput
                    id="model-path"
                    value={form.modelPath}
                    onChange={(_ev, val) => set('modelPath', val)}
                    isRequired
                    aria-invalid={submitted && !!errors.modelPath}
                    aria-describedby="model-path-helper"
                    placeholder="/models/meta-llama/Llama-3.1-8B-Instruct"
                  />
                </InputGroupItem>
                <InputGroupItem>
                  <Button variant="control" onClick={() => setBrowseOpen(true)}>
                    {t('deploy.browse.button')}
                  </Button>
                </InputGroupItem>
              </InputGroup>
              <FieldHelper
                hint={t('deploy.hints.modelPath')}
                error={errors.modelPath}
                showError={submitted}
                fieldId="model-path"
              />
            </FormGroup>

            <FormGroup
              label={t('deploy.fields.requiredMemory')}
              isRequired
              fieldId="required-memory"
            >
              <TextInput
                id="required-memory"
                type="number"
                value={form.requiredMemoryGib}
                onChange={(_ev, val) => set('requiredMemoryGib', val)}
                isRequired
                aria-invalid={submitted && !!errors.requiredMemoryGib}
                aria-describedby="required-memory-helper"
                placeholder="16"
                min={0}
                step={0.5}
              />
              <FieldHelper
                hint={t('deploy.hints.requiredMemory')}
                error={errors.requiredMemoryGib}
                showError={submitted}
                fieldId="required-memory"
              />
              {measuredProfile && measuredProfilePath === form.modelPath.trim() && (
                <FormHelperText>
                  <HelperText>
                    {(() => {
                      const bytes = formatBytes(measuredProfile.peakBytes);
                      const date = new Date(measuredProfile.measuredAt).toLocaleDateString();
                      const parsed = parseEngineArgs(form.engineArgs);
                      const formArgs = parsed.ok ? parsed.args : [];
                      const profileArgs = measuredProfile.engineArgs ?? [];
                      const argsMatch =
                        formArgs.length === profileArgs.length &&
                        formArgs.every((v: string, i: number) => v === profileArgs[i]);
                      const tpMatch =
                        String(measuredProfile.tensorParallel) === form.tensorParallel;
                      const deviceMatch =
                        (measuredProfile.deviceType ?? '') === (form.deviceType ?? '');
                      const mismatched: string[] = [];
                      if (!argsMatch)
                        mismatched.push(t('deploy.hints.measuredQualifiers.engineArgs'));
                      if (!tpMatch)
                        mismatched.push(
                          t('deploy.hints.measuredQualifiers.tensorParallel', {
                            value: measuredProfile.tensorParallel,
                          }),
                        );
                      if (!deviceMatch)
                        mismatched.push(
                          t('deploy.hints.measuredQualifiers.deviceType', {
                            value: measuredProfile.deviceType,
                          }),
                        );
                      const hasMismatch = mismatched.length > 0;
                      const key = hasMismatch
                        ? 'deploy.hints.measuredMemoryWithQualifiers'
                        : 'deploy.hints.measuredMemory';
                      const text = t(key, {
                        bytes,
                        deviceType: measuredProfile.deviceType,
                        runnerType: measuredProfile.runnerType,
                        samples: measuredProfile.samples,
                        date,
                        qualifiers: mismatched.join(', '),
                        count: measuredProfile.samples,
                      });
                      return (
                        <HelperTextItem variant={hasMismatch ? 'warning' : undefined}>
                          {text}
                        </HelperTextItem>
                      );
                    })()}
                  </HelperText>
                </FormHelperText>
              )}
            </FormGroup>

            <FormGroup label={t('deploy.fields.deviceType')} fieldId="device-type">
              <FormSelect
                id="device-type"
                value={form.deviceType}
                onChange={(_ev, val) => set('deviceType', val)}
                aria-label={t('deploy.fields.deviceType')}
              >
                {deviceOptions.map((opt) => (
                  <FormSelectOption key={opt.value} value={opt.value} label={opt.label} />
                ))}
              </FormSelect>
              <FieldHelper
                hint={t('deploy.hints.deviceType')}
                showError={false}
                fieldId="device-type"
              />
            </FormGroup>

            <FormGroup label={t('deploy.fields.pinned')} fieldId="pinned">
              <Switch
                id="pinned"
                label={t('deploy.fields.pinned')}
                isChecked={form.pinned}
                onChange={(_ev, checked) => set('pinned', checked)}
              />
              <FieldHelper hint={t('deploy.hints.pinned')} showError={false} fieldId="pinned" />
            </FormGroup>

            <FormGroup label={t('deploy.fields.allowCoLocation')} fieldId="allow-co-location">
              <Switch
                id="allow-co-location"
                label={t('deploy.fields.allowCoLocation')}
                isChecked={form.allowCoLocation}
                onChange={(_ev, checked) => set('allowCoLocation', checked)}
              />
              <FieldHelper
                hint={t('deploy.hints.allowCoLocation')}
                showError={false}
                fieldId="allow-co-location"
              />
            </FormGroup>

            <FormGroup label={t('deploy.fields.allowAutoMove')} fieldId="allow-auto-move">
              <Switch
                id="allow-auto-move"
                label={t('deploy.fields.allowAutoMove')}
                isChecked={form.allowAutoMove}
                onChange={(_ev, checked) => set('allowAutoMove', checked)}
              />
              <FieldHelper
                hint={t('deploy.hints.allowAutoMove')}
                showError={false}
                fieldId="allow-auto-move"
              />
            </FormGroup>

            <FormGroup label={t('deploy.fields.allowUnsafeWeights')} fieldId="allow-unsafe-weights">
              <Switch
                id="allow-unsafe-weights"
                label={t('deploy.fields.allowUnsafeWeights')}
                isChecked={form.allowUnsafeWeights}
                onChange={(_ev, checked) => set('allowUnsafeWeights', checked)}
              />
              <FormHelperText>
                <HelperText>
                  <HelperTextItem variant="warning">
                    {t('deploy.hints.allowUnsafeWeights')}
                  </HelperTextItem>
                </HelperText>
              </FormHelperText>
            </FormGroup>

            {/* Runner section: runner type, then runner-specific fields. */}
            <FormGroup label={t('deploy.fields.runnerType')} isRequired fieldId="runner-type">
              <FormSelect
                id="runner-type"
                value={form.runnerType}
                onChange={(_ev, val) => set('runnerType', val)}
                aria-label={t('deploy.fields.runnerType')}
              >
                {formRunnerOptions.map((opt) => (
                  <FormSelectOption key={opt.value} value={opt.value} label={opt.label} />
                ))}
              </FormSelect>
              {runnerFallback && (
                <FormHelperText>
                  <HelperText>
                    <HelperTextItem variant="warning">
                      {t('deploy.hints.runnerTypeFallback')}
                    </HelperTextItem>
                  </HelperText>
                </FormHelperText>
              )}
              <FieldHelper error={errors.runnerType} showError={submitted} fieldId="runner-type" />
            </FormGroup>

            <FormGroup label={t('deploy.fields.runtimeModule')} isRequired fieldId="runtime-module">
              <FormSelect
                id="runtime-module"
                value={form.runtimeModule}
                onChange={(_ev, val) => set('runtimeModule', val)}
                aria-label={t('deploy.fields.runtimeModule')}
                aria-invalid={submitted && !!errors.runtimeModule}
                validated={submitted && errors.runtimeModule ? 'error' : 'default'}
              >
                <FormSelectOption
                  value=""
                  label={t('deploy.fields.runtimeModulePlaceholder')}
                  isPlaceholder
                  isDisabled
                />
                {availableModules.map((entry) => (
                  <FormSelectOption
                    key={entry.sifName}
                    value={entry.sifName}
                    label={entry.sifName}
                  />
                ))}
              </FormSelect>
              <FieldHelper
                hint={
                  availableModules.length === 0
                    ? t('deploy.hints.runtimeModuleNone')
                    : t('deploy.hints.runtimeModule')
                }
                error={errors.runtimeModule}
                showError={submitted}
                fieldId="runtime-module"
              />
            </FormGroup>

            <FormGroup label={t('deploy.fields.servedModelName')} fieldId="served-model-name">
              <TextInput
                id="served-model-name"
                value={form.servedModelName}
                onChange={(_ev, val) => set('servedModelName', val)}
                aria-invalid={submitted && !!errors.servedModelName}
                aria-describedby="served-model-name-helper"
                placeholder="meta-llama/Llama-3.1-8B-Instruct"
              />
              <FieldHelper
                hint={t('deploy.hints.servedModelName')}
                error={errors.servedModelName}
                showError={submitted}
                fieldId="served-model-name"
              />
            </FormGroup>

            <FormGroup label={t('deploy.fields.tensorParallel')} fieldId="tensor-parallel">
              <TextInput
                id="tensor-parallel"
                type="number"
                value={form.tensorParallel}
                onChange={(_ev, val) => set('tensorParallel', val)}
                aria-invalid={submitted && !!errors.tensorParallel}
                aria-describedby="tensor-parallel-helper"
                min={1}
                step={1}
              />
              <FieldHelper
                hint={t('deploy.hints.tensorParallel')}
                error={errors.tensorParallel}
                showError={submitted}
                fieldId="tensor-parallel"
              />
            </FormGroup>

            <FormGroup label={t('deploy.fields.engineArgs')} fieldId="engine-args">
              <TextArea
                id="engine-args"
                value={form.engineArgs}
                onChange={(_ev, val) => set('engineArgs', val)}
                aria-invalid={submitted && !!errors.engineArgs}
                aria-describedby="engine-args-helper"
                placeholder={t('deploy.fields.engineArgsPlaceholder')}
                rows={5}
                style={{ fontFamily: 'monospace' }}
              />
              <FieldHelper
                hint={t('deploy.hints.engineArgs')}
                error={errors.engineArgs}
                showError={submitted}
                fieldId="engine-args"
              />
            </FormGroup>

            <ActionGroup>
              <Button
                variant="primary"
                type="submit"
                isLoading={edit ? updateModel.isPending : deployModel.isPending}
                isDisabled={edit ? updateModel.isPending : deployModel.isPending}
              >
                {edit ? t('edit.button') : t('deploy.button')}
              </Button>
              <Button
                variant="link"
                onClick={() =>
                  void navigate(
                    edit && routeModelName
                      ? `/models/${encodeURIComponent(routeModelName)}`
                      : '/models',
                  )
                }
              >
                {tCommon('actions.cancel')}
              </Button>
            </ActionGroup>
          </Form>
        </CardBody>
      </Card>

      <WeightsBrowserModal
        isOpen={browseOpen}
        onClose={() => setBrowseOpen(false)}
        onSelect={(absolutePath) => set('modelPath', absolutePath)}
      />

      {logsModalModelName && logsModalInstanceId && (
        <DeployLogsModal
          modelName={logsModalModelName}
          instanceId={logsModalInstanceId}
          isOpen={logsModalModelName !== null}
          onClose={closeLogsModal}
        />
      )}
    </PageSection>
  );
}
