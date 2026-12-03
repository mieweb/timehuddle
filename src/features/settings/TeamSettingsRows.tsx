import { Text } from '@mieweb/ui';
import React, { useCallback, useMemo, useState } from 'react';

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

/** Every setting a save can fail for: the switches plus the closed-workday choice. */
type SettingKey = TeamSettingKey | 'huddleClosedWorkdayHours';

const GroupLabel: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <Text variant="muted" size="xs" weight="semibold" className="mb-3 uppercase tracking-widest">
    {children}
  </Text>
);

/**
 * A team's own settings (plan requirement, ticket timers, closed-workday hours, auto-accept), each with where its
 * value comes from. Shared by the Teams page's Settings tab and Settings → Team,
 * so both read and write the same team document.
 */
export const TeamSettingsRows: React.FC<{ team: Team }> = ({ team }) => {
  const { organizations, enterprises, refetchTeams } = useTeam();
  // The switch shows the value being saved until the server confirms it.
  const [saving, setSaving] = useState(false);
  const [pending, setPending] = useState<Partial<Record<TeamSettingKey, boolean>>>({});
  const [pendingHours, setPendingHours] = useState<ClosedWorkdayHours | null>(null);
  // A failed save, shown under the setting it was for.
  const [error, setError] = useState<{ key: SettingKey; message: string } | null>(null);

  // Names for "Inherited from …" / "Locked by …"; absent when the viewer can't see them.
  const names = useMemo(() => {
    const org = organizations.find((o) => o.id === team.orgId);
    return {
      org: org?.name,
      enterprise: enterprises.find((e) => e.id === org?.enterpriseId)?.name,
    };
  }, [organizations, enterprises, team.orgId]);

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
        setError({ key, message: e.message || SETTINGS_STRINGS.failedToSave });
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
        setError({
          key: 'huddleClosedWorkdayHours',
          message: e.message || SETTINGS_STRINGS.failedToSave,
        });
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

  const saveError = (key: SettingKey) =>
    error?.key === key ? (
      <Text variant="destructive" size="xs" className="team-setting-error -mt-4 mb-4" role="alert">
        {error.message}
      </Text>
    ) : null;

  const row = (key: TeamSettingKey, className: string) => {
    const copy = SETTINGS_STRINGS.teamSettings[key];
    const setting = team.resolvedSettings[key] as ResolvedSetting | undefined;
    // A server from before a setting existed doesn't send it.
    if (!setting) return null;
    return (
      <React.Fragment key={key}>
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
        {saveError(key)}
      </React.Fragment>
    );
  };

  return (
    <div className="team-settings-rows">
      <GroupLabel>{SETTINGS_STRINGS.teamSettings.clockGroup}</GroupLabel>
      {row('requirePlanForClock', 'team-setting-plan-for-clock')}
      {row('ticketTimers', 'team-setting-ticket-timers')}
      {team.resolvedSettings.huddleClosedWorkdayHours && (
        <GroupLabel>{SETTINGS_STRINGS.teamSettings.huddleGroup}</GroupLabel>
      )}
      {closedWorkdayRow()}
      {saveError('huddleClosedWorkdayHours')}
      <GroupLabel>{SETTINGS_STRINGS.teamSettings.membershipGroup}</GroupLabel>
      {row('autoAcceptJoins', 'team-setting-auto-accept')}
    </div>
  );
};
