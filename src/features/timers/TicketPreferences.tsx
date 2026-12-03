import { Alert, Button, Switch, Text } from '@mieweb/ui';
import React, { useState } from 'react';

import { useTeam } from '../../lib/TeamContext';
import { describeSetting } from '../settings/settingsCopy';
import { useSourceNames } from '../settings/useSourceNames';
import { autoStartFirstTicketFor, useTicketPrefs } from './ticketPrefs';
import { ticketPrefsText as text } from './ticketTimerStrings';

/**
 * Settings → Ticket preferences (#915): the person's own choices about ticket
 * timers. Auto-start follows the selected team's setting until they choose.
 */
export const TicketPreferences: React.FC = () => {
  const { selectedTeam } = useTeam();
  const { prefs, update } = useTicketPrefs();
  const names = useSourceNames(selectedTeam?.orgId);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const setting = selectedTeam?.resolvedSettings.autoStartFirstTicket;
  const locked = !!setting?.locked;
  const ownChoice = !locked && prefs?.autoStartFirstTicket != null;
  const statusId = 'ticket-pref-auto-start-status';
  const status = locked
    ? describeSetting(setting!, 'team', names)
    : ownChoice
      ? text.ownChoice
      : selectedTeam
        ? text.followingTeam(selectedTeam.name)
        : text.followingDefault;

  const save = async (value: boolean | null) => {
    setSaving(true);
    setError(null);
    try {
      await update({ autoStartFirstTicket: value });
    } catch (e) {
      setError(e instanceof Error ? e.message : text.saveFailed);
    } finally {
      setSaving(false);
    }
  };

  return (
    // Padded like the Settings page's other rows: its Section card adds none.
    <div className="ticket-preferences">
      {error && (
        <div className="ticket-pref-error px-5 pt-3.5">
          <Alert variant="danger" role="alert">
            {error}
          </Alert>
        </div>
      )}
      <div className="ticket-pref-auto-start flex items-center justify-between gap-4 px-5 py-3.5">
        <div className="ticket-pref-auto-start-text min-w-0">
          <Text size="sm" weight="medium">
            {text.autoStartTitle}
          </Text>
          <Text variant="muted" size="xs" className="mt-0.5">
            {text.autoStartDescription}
          </Text>
          <div className="ticket-pref-source mt-0.5 flex items-center gap-2">
            <Text id={statusId} variant="muted" size="xs">
              {status}
            </Text>
            {ownChoice && (
              <Button variant="link" size="sm" disabled={saving} onClick={() => void save(null)}>
                {text.useTeamSetting}
              </Button>
            )}
          </div>
        </div>
        <div className="ticket-pref-auto-start-switch shrink-0">
          <Switch
            checked={autoStartFirstTicketFor(selectedTeam, prefs)}
            disabled={saving || locked || prefs === null}
            aria-label={text.autoStartSwitchLabel}
            aria-describedby={statusId}
            onCheckedChange={(checked) => void save(checked)}
          />
        </div>
      </div>
    </div>
  );
};
