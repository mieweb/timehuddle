import { Button, Select, Text } from '@mieweb/ui';
import React from 'react';

import type { ResolvedSetting } from '../../lib/api';
import { SETTINGS_STRINGS, describeSetting, type SourceNames } from './settingsCopy';

interface TeamChoiceSettingRowProps<T extends string | number> {
  /** Semantic class for the row; e2e specs find the setting by it. */
  className: string;
  title: string;
  description: string;
  /** Accessible name of the choice list. */
  selectLabel: string;
  setting: ResolvedSetting<T>;
  names: SourceNames;
  options: { value: T; label: string }[];
  /** The value shown: the saved one, or the optimistic one while saving. */
  value: T;
  saving: boolean;
  onChange: (value: T) => void;
  onReset: () => void;
}

/** One team setting with a fixed set of choices: where the value comes from, and a way back to inherited. */
export function TeamChoiceSettingRow<T extends string | number>({
  className,
  title,
  description,
  selectLabel,
  setting,
  names,
  options,
  value,
  saving,
  onChange,
  onReset,
}: TeamChoiceSettingRowProps<T>) {
  const statusId = `${className}-status`;
  const canReset = setting.source === 'team' && !setting.locked;

  return (
    <div className={`${className} mb-6 flex items-center justify-between gap-4`}>
      <div>
        <Text size="sm" weight="medium">
          {title}
        </Text>
        <Text variant="muted" size="xs">
          {description}
        </Text>
        <div className="team-setting-source flex items-center gap-2">
          <Text id={statusId} variant="muted" size="xs">
            {describeSetting(setting, 'team', names)}
          </Text>
          {canReset && (
            <Button variant="link" size="sm" disabled={saving} onClick={onReset}>
              {SETTINGS_STRINGS.resetToInherited}
            </Button>
          )}
        </div>
      </div>
      <Select
        hideLabel
        label={selectLabel}
        aria-describedby={statusId}
        options={options.map((option) => ({ value: String(option.value), label: option.label }))}
        value={String(value)}
        disabled={saving || setting.locked}
        onValueChange={(next) => {
          const chosen = options.find((option) => String(option.value) === next);
          if (chosen) onChange(chosen.value);
        }}
      />
    </div>
  );
}
