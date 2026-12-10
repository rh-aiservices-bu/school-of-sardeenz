import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Dropdown,
  DropdownItem,
  DropdownList,
  MenuToggle,
  type MenuToggleElement,
} from '@patternfly/react-core';

import type { ExportFormat, ExportText } from '../../api/client';
import { useExportModels } from '../../hooks/useModelImport';
import { downloadTextFile } from '../../utils/download';

/** Two-item dropdown: download every model's configuration as YAML or JSON. */
export function ModelExportMenu({
  onError,
  isDisabled,
}: {
  onError?: (message: string) => void;
  isDisabled?: boolean;
}) {
  const { t } = useTranslation('models');
  const exportModels = useExportModels();
  const [isOpen, setIsOpen] = useState(false);

  const download = (format: ExportFormat): void => {
    exportModels.mutate(format, {
      onSuccess: ({ text, contentType }: ExportText) => {
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        downloadTextFile(
          `sardeenz-models-${stamp}.${format}`,
          text,
          contentType || (format === 'yaml' ? 'application/yaml' : 'application/json'),
        );
      },
      onError: (err: unknown) => onError?.(err instanceof Error ? err.message : t('export.failed')),
    });
  };

  return (
    <Dropdown
      isOpen={isOpen}
      onSelect={() => setIsOpen(false)}
      onOpenChange={(open) => setIsOpen(open)}
      toggle={(toggleRef: React.Ref<MenuToggleElement>) => (
        <MenuToggle
          ref={toggleRef}
          variant="secondary"
          onClick={() => setIsOpen(!isOpen)}
          isExpanded={isOpen}
          isDisabled={isDisabled || exportModels.isPending}
          aria-label={t('export.menuLabel')}
        >
          {t('export.menuLabel')}
        </MenuToggle>
      )}
    >
      <DropdownList>
        <DropdownItem key="json" itemId="json" onClick={() => download('json')}>
          {t('export.json')}
        </DropdownItem>
        <DropdownItem key="yaml" itemId="yaml" onClick={() => download('yaml')}>
          {t('export.yaml')}
        </DropdownItem>
      </DropdownList>
    </Dropdown>
  );
}
