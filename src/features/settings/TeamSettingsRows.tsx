import { Text } from '@mieweb/ui';
import React, { useCallback, useState } from 'react';

import {
  CLOSED_WORKDAY_HOURS,
  teamApi,
  type ClosedWorkdayHours,
  type ResolvedSetting,
  type Team,
  type TeamSettingKey,
} from '../../lib/api';
import { useTeam } from '../../lib/TeamContext';
import { TeamChoiceSettingRow } from './TeamChoiceSettingRow';
import { TeamSettingRow } from './TeamSettingRow';
import { SETTINGS_STRINGS } from './settingsCopy';
import { useSourceNames } from './useSourceNames';

const GroupLabel: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <Text variant="muted" size="xs" weight="semibold" className="mb-3 uppercase tracking-widest">
    {children}
  </Text>
);

/**
 * A team's own settings (plan requirement, auto-accept), each with where its
 * value comes from. Shared by the Teams page's Settings tab and Settings → Team,
 * so both read and write the same team document.
 */
export const TeamSettingsRows: React.FC<{ team: Team }> = ({ team }) => {
  const { refetchTeams } = useTeam();
  // The switch shows the value being saved until the server confirms it.
  const [saving, setSaving] = useState(false);
  const [pending, setPending] = useState<Partial<Record<TeamSettingKey, boolean>>>({});
  const [pendingHours, setPendingHours] = useState<ClosedWorkdayHours | null>(null);
  const [error, setError] = useState<string | null>(null);

  const names = useSourceNames(team.orgId);

  // `value` null resets the setting to the inherited one.
  const update = useCallback(
    async (key: TeamSettingKey, value: boolean | null) => {
      setSaving(true);
      if (value !== null) setPending({ [key]: value });
      setError(null);
      try {
        await teamApi.updateSettings(team.id, { [key]: value });
        refetchTeams();
      } catch (e: any) {
        setError(e.message || SETTINGS_STRINGS.failedToSave);
      } finally {
        setSaving(false);
        setPending({});
      }
    },
    [team.id, refetchTeams],
  );

  // `hours` null resets the setting to the inherited one.
  const updateHours = useCallback(
    async (hours: ClosedWorkdayHours | null) => {
      setSaving(true);
      setPendingHours(hours);
      setError(null);
      try {
        await teamApi.updateSettings(team.id, { huddleClosedWorkdayHours: hours });
        refetchTeams();
      } catch (e: any) {
        setError(e.message || SETTINGS_STRINGS.failedToSave);
      } finally {
        setSaving(false);
        setPendingHours(null);
      }
    },
    [team.id, refetchTeams],
  );

  const closedWorkdayRow = () => {
    const setting = team.resolvedSettings.huddleClosedWorkdayHours;
    if (!setting) return null;
    const copy = SETTINGS_STRINGS.teamSettings.closedWorkdayHours;
    return (
      <TeamChoiceSettingRow
        className="team-setting-closed-workday-hours"
        title={copy.title}
        description={copy.description}
        selectLabel={copy.selectLabel}
        setting={setting}
        names={names}
        options={CLOSED_WORKDAY_HOURS.map((hours) => ({
          value: hours,
          label: copy.options[hours],
        }))}
        value={pendingHours ?? setting.value}
        saving={saving}
        onChange={(hours) => void updateHours(hours)}
        onReset={() => void updateHours(null)}
      />
    );
  };

  const row = (key: TeamSettingKey, className: string) => {
    const copy = SETTINGS_STRINGS.teamSettings[key];
    const setting = team.resolvedSettings[key] as ResolvedSetting | undefined;
    // A server from before a setting existed doesn't send it.
    if (!setting) return null;
    return (
      <TeamSettingRow
        className={className}
        title={copy.title}
        description={copy.description}
        switchLabel={copy.switchLabel}
        setting={setting}
        names={names}
        checked={pending[key] ?? setting.value}
        saving={saving}
        onToggle={(checked) => void update(key, checked)}
        onReset={() => void update(key, null)}
      />
    );
  };

  return (
    <div className="team-settings-rows">
      <GroupLabel>{SETTINGS_STRINGS.teamSettings.clockGroup}</GroupLabel>
      {row('requirePlanForClock', 'team-setting-plan-for-clock')}
      {row('autoStartFirstTicket', 'team-setting-auto-start-first-ticket')}
      {error && (
        <Text variant="destructive" size="xs" className="mb-4" role="alert">
          {error}
        </Text>
      )}
      {team.resolvedSettings.huddleClosedWorkdayHours && (
        <GroupLabel>{SETTINGS_STRINGS.teamSettings.huddleGroup}</GroupLabel>
      )}
      {closedWorkdayRow()}
      <GroupLabel>{SETTINGS_STRINGS.teamSettings.membershipGroup}</GroupLabel>
      {row('autoAcceptJoins', 'team-setting-auto-accept')}
    </div>
  );
};
