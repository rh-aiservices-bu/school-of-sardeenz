import { Card, CardBody, ClipboardCopy, ClipboardCopyVariant } from '@patternfly/react-core';
import { useTranslation } from 'react-i18next';
import { useConfig } from '../hooks/useConfig';
import { openaiBaseUrl, oipBaseUrl } from '../utils/inference';

// Front-and-center, copyable inference base URLs for the home view — sourced from the BFF's
// GET /api/config (never window.location.origin, which only works when the proxy shares the
// dashboard's ingress). Both protocol families are always mounted on the proxy (data-driven
// activation — ADR-021), so both rows are shown unconditionally, with no catalog dependency.
export function InferenceUrlBanner() {
  const { t } = useTranslation('cluster');
  const { data } = useConfig();

  if (!data?.inferenceUrl) return null;

  const openaiUrl = openaiBaseUrl(data.inferenceUrl);
  const oipUrl = oipBaseUrl(data.inferenceUrl);

  const rows = [
    {
      label: t('overview.inferenceUrl.openai.label'),
      url: openaiUrl,
      description: t('overview.inferenceUrl.openai.description'),
      copyAria: t('overview.inferenceUrl.openai.copyAria'),
    },
    {
      label: t('overview.inferenceUrl.oip.label'),
      url: oipUrl,
      description: t('overview.inferenceUrl.oip.description'),
      copyAria: t('overview.inferenceUrl.oip.copyAria'),
    },
  ];

  // Two compact rows, always visible: label, copyable URL, one-line hint. No Grid — at this
  // height the card is a strip, not a panel.
  return (
    <Card isCompact>
      <CardBody
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: 'var(--pf-t--global--spacer--xs)',
          paddingBlock: 'var(--pf-t--global--spacer--sm)',
        }}
      >
        {rows.map((row) => (
          <div
            key={row.label}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 'var(--pf-t--global--spacer--sm)',
              minHeight: '24px',
            }}
          >
            <span
              style={{
                flex: '0 0 auto',
                fontSize: 'var(--pf-t--global--font--size--sm)',
                fontWeight: 'var(--pf-t--global--font--weight--bold)',
                color: 'var(--pf-t--global--text--color--subtle)',
              }}
            >
              {row.label}
            </span>
            <div style={{ flex: '1 1 auto', minWidth: 0 }}>
              <ClipboardCopy
                isReadOnly
                hoverTip={t('overview.inferenceUrl.copy')}
                clickTip={t('overview.inferenceUrl.copied')}
                variant={ClipboardCopyVariant.inline}
                aria-label={row.copyAria}
                style={{ wordBreak: 'break-all' }}
              >
                {row.url}
              </ClipboardCopy>
            </div>
            <span
              title={row.description}
              style={{
                flex: '0 1 320px',
                minWidth: 0,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
                fontSize: 'var(--pf-t--global--font--size--xs)',
                color: 'var(--pf-t--global--text--color--subtle)',
              }}
            >
              {row.description}
            </span>
          </div>
        ))}
      </CardBody>
    </Card>
  );
}
