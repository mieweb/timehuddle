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
import { isTeamMember } from '../../lib/organizationAccess';
import { useTeam } from '../../lib/TeamContext';
import { useSession } from '../../lib/useSession';
import { usePulseEmbed } from '../pulse-embed/usePulseEmbed';
import { StandupScheduleRow } from './StandupScheduleRow';
import { TeamChoiceSettingRow } from './TeamChoiceSettingRow';
import { TeamSettingRow } from './TeamSettingRow';
import { PULSE_SETTING_KEYS, SETTINGS_STRINGS } from './settingsCopy';
import { useSourceNames } from './useSourceNames';

const GroupLabel: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <Text variant="muted" size="xs" weight="semibold" className="mb-3 uppercase tracking-widest">
    {children}
  </Text>
);

// Semantic classes for the Pulse rows; e2e specs find a setting by its row's class.
const PULSE_ROW_CLASS = {
  pulseInApp: 'team-setting-pulse-in-app',
  pulseClockInOut: 'team-setting-pulse-clock',
  pulseSharedDevice: 'team-setting-pulse-shared-phones',
} as const;

/**
 * A team's own settings (plan requirement, auto-accept, Pulse), each with where its
 * value comes from. Shared by the Teams page's Settings tab and Settings → Team,
 * so both read and write the same team document.
 */
export const TeamSettingsRows: React.FC<{ team: Team }> = ({ team }) => {
  const { refetchTeams } = useTeam();
  const { user } = useSession();
  // Huddle accepts an explicit team admin even if absent from members.
  // Organization ownership alone only grants access to general settings.
  const showSchedule =
    !team.isPersonal && !!user && (isTeamMember(team, user.id) || team.admins.includes(user.id));
  const { refresh: refreshPulse } = usePulseEmbed();
  // The switch shows the value being saved until the server confirms it.
  const [saving, setSaving] = useState(false);
  const [pending, setPending] = useState<Partial<Record<TeamSettingKey, boolean>>>({});
  const [pendingHours, setPendingHours] = useState<ClosedWorkdayHours | null>(null);
  // A failed save's message, shown under the row that failed.
  const [error, setError] = useState<{
    key: TeamSettingKey | 'huddleClosedWorkdayHours';
    message: string;
  } | null>(null);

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
        // The recorder reads its own resolved settings from pulseUploadTypes.list.
        if (key in PULSE_ROW_CLASS) refreshPulse();
      } catch (e: any) {
        setError({ key, message: e.message || SETTINGS_STRINGS.failedToSave });
      } finally {
        setSaving(false);
        setPending({});
      }
    },
    [team.id, refetchTeams, refreshPulse],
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

  const row = (key: TeamSettingKey, className: string) => {
    const copy = SETTINGS_STRINGS.teamSettings[key];
    const setting = team.resolvedSettings[key] as ResolvedSetting | undefined;
    // A server from before a setting existed doesn't send it.
    if (!setting) return null;
    return (
      <>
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
        {error?.key === key && (
          <Text variant="destructive" size="xs" className="mb-4" role="alert">
            {error.message}
          </Text>
        )}
      </>
    );
  };

  return (
    <div className="team-settings-rows">
      <GroupLabel>{SETTINGS_STRINGS.teamSettings.clockGroup}</GroupLabel>
      {row('requirePlanForClock', 'team-setting-plan-for-clock')}
      {row('autoStartFirstTicket', 'team-setting-auto-start-first-ticket')}
      {(team.resolvedSettings.huddleClosedWorkdayHours || showSchedule) && (
        <GroupLabel>{SETTINGS_STRINGS.teamSettings.huddleGroup}</GroupLabel>
      )}
      {showSchedule && <StandupScheduleRow key={team.id} teamId={team.id} />}
      {closedWorkdayRow()}
      {error?.key === 'huddleClosedWorkdayHours' && (
        <Text variant="destructive" size="xs" className="mb-4" role="alert">
          {error.message}
        </Text>
      )}
      <GroupLabel>{SETTINGS_STRINGS.teamSettings.membershipGroup}</GroupLabel>
      {row('autoAcceptJoins', 'team-setting-auto-accept')}
      {PULSE_SETTING_KEYS.some((key) => team.resolvedSettings[key]) && (
        <>
          <GroupLabel>{SETTINGS_STRINGS.teamSettings.pulseGroup}</GroupLabel>
          {PULSE_SETTING_KEYS.map((key) => (
            <React.Fragment key={key}>{row(key, PULSE_ROW_CLASS[key])}</React.Fragment>
          ))}
        </>
      )}
    </div>
  );
};
