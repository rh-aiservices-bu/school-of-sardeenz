import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ActionGroup,
  Alert,
  AlertVariant,
  Button,
  Form,
  FormGroup,
  FormHelperText,
  HelperText,
  HelperTextItem,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  ModalVariant,
  TextInput,
} from '@patternfly/react-core';
import { ApiError } from '../../api/client';
import { useStartWeightsPlacement } from '../../hooks/useWeightsPlacements';

// D5: digest-pinned only — a mutable tag (or anything without a sha256 digest) never leaves the
// browser. The control plane validates again; this is UX.
const REFERENCE_PATTERN = /^oras:\/\/\S+@sha256:[0-9a-f]{64}$/;
// One path segment, not dot-prefixed — `.staging` (and `.`/`..`) are platform-reserved, so a
// placement can only ever create a plain direct child of the weights root.
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function FieldMessage({
  hint,
  error,
  showError,
  fieldId,
}: {
  hint: string;
  error?: string;
  showError: boolean;
  fieldId: string;
}) {
  const hasError = showError && !!error;
  return (
    <FormHelperText>
      <HelperText>
        {hasError ? (
          <HelperTextItem id={`${fieldId}-helper`} variant="error">
            {error}
          </HelperTextItem>
        ) : (
          <HelperTextItem id={`${fieldId}-helper`}>{hint}</HelperTextItem>
        )}
      </HelperText>
    </FormHelperText>
  );
}

function submitErrorTitleKey(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 409) return 'placement.errors.conflict';
    if (error.status === 503) return 'placement.errors.notWritable';
    if (error.status === 400) return 'placement.errors.invalid';
  }
  return 'placement.errors.submitFailed';
}

export function PlaceWeightsModal({ isOpen, onClose }: { isOpen: boolean; onClose: () => void }) {
  const { t } = useTranslation('weights');
  const { t: tCommon } = useTranslation('common');
  const start = useStartWeightsPlacement();
  const [reference, setReference] = useState('');
  const [name, setName] = useState('');
  const [submitted, setSubmitted] = useState(false);
  const [submitError, setSubmitError] = useState<unknown>(null);

  // A closed modal keeps no half-typed form (or last attempt's error) for the next open.
  useEffect(() => {
    if (!isOpen) return;
    setReference('');
    setName('');
    setSubmitted(false);
    setSubmitError(null);
  }, [isOpen]);

  const trimmedReference = reference.trim();
  const trimmedName = name.trim();
  const referenceError = REFERENCE_PATTERN.test(trimmedReference)
    ? undefined
    : t('placement.validation.referenceFormat');
  const nameError =
    trimmedName.length === 0
      ? t('placement.validation.nameRequired')
      : NAME_PATTERN.test(trimmedName)
        ? undefined
        : t('placement.validation.nameFormat');

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    setSubmitted(true);
    if (referenceError || nameError) return;

    setSubmitError(null);
    start.mutate(
      { reference: trimmedReference, name: trimmedName },
      {
        onSuccess: () => onClose(),
        onError: (error) => setSubmitError(error),
      },
    );
  };

  const errorTitleKey = submitError ? submitErrorTitleKey(submitError) : undefined;

  return (
    <Modal
      variant={ModalVariant.medium}
      isOpen={isOpen}
      onClose={onClose}
      aria-label={t('placement.title')}
    >
      <ModalHeader title={t('placement.title')} />
      <ModalBody>
        {errorTitleKey && (
          <Alert
            variant={AlertVariant.danger}
            isInline
            title={t(errorTitleKey)}
            style={{ marginBottom: 'var(--pf-t--global--spacer--md)' }}
          >
            {errorTitleKey === 'placement.errors.submitFailed' && submitError instanceof Error
              ? submitError.message
              : undefined}
          </Alert>
        )}

        <Form id="place-weights-form" onSubmit={handleSubmit} noValidate>
          <FormGroup
            label={t('placement.fields.reference')}
            isRequired
            fieldId="placement-reference"
          >
            <TextInput
              id="placement-reference"
              value={reference}
              onChange={(_event, value) => setReference(value)}
              isRequired
              aria-invalid={submitted && !!referenceError}
              aria-describedby="placement-reference-helper"
              placeholder="oras://quay.io/org/model:1.0@sha256:<64 hex>"
            />
            <FieldMessage
              hint={t('placement.hints.reference')}
              error={referenceError}
              showError={submitted}
              fieldId="placement-reference"
            />
          </FormGroup>

          <FormGroup label={t('placement.fields.name')} isRequired fieldId="placement-name">
            <TextInput
              id="placement-name"
              value={name}
              onChange={(_event, value) => setName(value)}
              isRequired
              aria-invalid={submitted && !!nameError}
              aria-describedby="placement-name-helper"
              placeholder="model-x"
            />
            <FieldMessage
              hint={t('placement.hints.name')}
              error={nameError}
              showError={submitted}
              fieldId="placement-name"
            />
          </FormGroup>
        </Form>
      </ModalBody>
      <ModalFooter>
        <ActionGroup>
          <Button
            variant="primary"
            type="submit"
            form="place-weights-form"
            isLoading={start.isPending}
            isDisabled={start.isPending}
          >
            {t('placement.action')}
          </Button>
          <Button variant="link" onClick={onClose} isDisabled={start.isPending}>
            {tCommon('actions.cancel')}
          </Button>
        </ActionGroup>
      </ModalFooter>
    </Modal>
  );
}
