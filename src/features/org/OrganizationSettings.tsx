/**
 * OrganizationSettings — Settings → Organization, for owners and admins of the
 * selected organization: the defaults its teams inherit (with locks) and its
 * ticket ID prefixes. Both cards are unchanged from when they sat on Members,
 * apart from the Pulse defaults.
 */
import { Alert, Spinner } from '@mieweb/ui';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  ApiError,
  orgApi,
  type SettingsEditView,
  type SettingsPatch,
  type SourcePrefix,
} from '../../lib/api';
import { useRefresh } from '../../lib/RefreshContext';
import { useTeam } from '../../lib/TeamContext';
import { NOTIFICATION_DEFAULT_ROWS } from '../notifications/notificationCopy';
import { usePulseEmbed } from '../pulse-embed/usePulseEmbed';
import { DefaultsCard, type DefaultSettingRow } from '../settings/DefaultsCard';
import { SETTINGS_STRINGS, changesPulseDefaults, pulseDefaultRows } from '../settings/settingsCopy';
import { TicketIdsCard } from './TicketIdsCard';
import { RepoLinksCard } from './RepoLinksCard';

export const TEAM_DEFAULT_ROWS: DefaultSettingRow[] = [
  {
    key: 'requirePlanForClock',
    title: 'Require a plan for every clock-in/out',
    description: 'Teams without their own choice follow this.',
    lockable: true,
  },
  {
    key: 'autoStartFirstTicket',
    title: SETTINGS_STRINGS.teamSettings.autoStartFirstTicket.title,
    description:
      'Teams without their own choice follow this. Locked, members can no longer choose for themselves.',
    lockable: true,
  },
  {
    key: 'autoAcceptJoins',
    title: 'Auto-accept join requests',
    description: 'Anyone joining a team with its code is added without admin approval.',
    lockable: true,
  },
  {
    key: 'allowAutoJoin',
    title: 'Auto-join the organization',
    description: 'People who join a team here are added to the organization too.',
    lockable: false,
  },
  {
    key: 'parallelTimers',
    title: SETTINGS_STRINGS.parallelTimers.title,
    description: SETTINGS_STRINGS.parallelTimers.description,
    lockable: false,
  },
  ...NOTIFICATION_DEFAULT_ROWS,
  ...pulseDefaultRows('org'),
];

const STRINGS = {
  title: 'Team defaults',
  description:
    'Defaults for every team in this organization. A team can override a default unless it is locked.',
  failedToLoad: 'Failed to load organization settings',
  failedToSave: 'Failed to update settings',
  loading: 'Loading organization settings',
} as const;

interface Loaded {
  orgId: string;
  view: SettingsEditView;
  canEditTicketIds: boolean;
  ticketPrefix: string;
  sourcePrefixes: SourcePrefix[];
}

export const OrganizationSettings: React.FC = () => {
  const { refresh: refreshPulse } = usePulseEmbed();
  const { selectedOrgId, organizations, enterprises, refreshTeamSettings, refetchOrganizations } =
    useTeam();
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  // A pull-to-refresh can overlap the first load; only the latest one may write.
  const loadSeq = useRef(0);
  const load = useCallback(async () => {
    if (!selectedOrgId) return;
    const seq = ++loadSeq.current;
    setLoadError(null);
    try {
      const organization = await orgApi.getOrganizationById(selectedOrgId);
      if (seq !== loadSeq.current) return;
      setLoaded({
        orgId: selectedOrgId,
        view: organization,
        canEditTicketIds: organization.canEditTicketIds,
        ticketPrefix: organization.ticketPrefix,
        sourcePrefixes: organization.sourcePrefixes,
      });
    } catch (err) {
      if (seq !== loadSeq.current) return;
      setLoadError(err instanceof ApiError ? err.message : STRINGS.failedToLoad);
    }
  }, [selectedOrgId]);

  useEffect(() => {
    void load();
  }, [load]);

  useRefresh(load);

  const save = useCallback(
    async (patch: { settings?: SettingsPatch; locks?: SettingsPatch }) => {
      if (!selectedOrgId) return;
      setSaving(true);
      setSaveError(null);
      try {
        const view = await orgApi.updateSettings(selectedOrgId, patch);
        // A load still in flight was asked before this save; drop its answer.
        loadSeq.current++;
        setLoaded((prev) => (prev?.orgId === selectedOrgId ? { ...prev, view } : prev));
        refreshTeamSettings();
        if (changesPulseDefaults(patch)) refreshPulse();
        refetchOrganizations();
      } catch (err) {
        setSaveError(err instanceof ApiError ? err.message : STRINGS.failedToSave);
      } finally {
        setSaving(false);
      }
    },
    [selectedOrgId, refreshTeamSettings, refetchOrganizations, refreshPulse],
  );

  // Names for "Locked by …" / "Inherited from …"; the enterprise's is absent for non-members.
  const enterpriseName = useMemo(() => {
    const enterpriseId = organizations.find((o) => o.id === selectedOrgId)?.enterpriseId;
    return enterprises.find((e) => e.id === enterpriseId)?.name;
  }, [organizations, enterprises, selectedOrgId]);

  if (loadError) return <Alert variant="danger">{loadError}</Alert>;
  if (!selectedOrgId || loaded?.orgId !== selectedOrgId) {
    return (
      <div className="flex justify-center py-8">
        <Spinner size="md" label={STRINGS.loading} />
      </div>
    );
  }

  return (
    <>
      <DefaultsCard
        level="org"
        title={STRINGS.title}
        description={STRINGS.description}
        rows={TEAM_DEFAULT_ROWS}
        view={loaded.view}
        names={{ enterprise: enterpriseName }}
        saving={saving}
        error={saveError}
        onSave={(patch) => void save(patch)}
      />
      {loaded.canEditTicketIds && (
        <TicketIdsCard
          orgId={selectedOrgId}
          ticketPrefix={loaded.ticketPrefix}
          sourcePrefixes={loaded.sourcePrefixes}
        />
      )}
      {loaded.canEditTicketIds && <RepoLinksCard orgId={selectedOrgId} />}
    </>
  );
};
