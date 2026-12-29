import { Alert, AlertDescription, Autocomplete, Spinner } from '@mieweb/ui';
import { useEffect, useState } from 'react';

import { redmineApi, ticketApi, type RedmineIssue, type Ticket } from '../../lib/api';
import { useTeam } from '../../lib/TeamContext';
import { useSession } from '../../lib/useSession';
import { planTicketName } from '../huddle/planItems';
import {
  isCompleteQuery,
  SEARCH_DEBOUNCE_MS,
  shouldSearchServer,
} from '../tickets/redmine/suggestions';
import { ticketKey } from '../tickets/sources/types';
import { sessionLogText as text } from './sessionLogStrings';

interface MissedTicketPickerProps {
  existingKeys: string[];
  includeRedmine: boolean;
  onAdd: (key: string) => Promise<void>;
  disabled?: boolean;
}

/** A search and its results belong only to the person who typed it. */
export function MissedTicketPicker(props: MissedTicketPickerProps) {
  const { user } = useSession();
  return user ? <MissedTicketSearch key={user.id} {...props} /> : null;
}

function MissedTicketSearch({
  existingKeys,
  includeRedmine,
  onAdd,
  disabled,
}: MissedTicketPickerProps) {
  const { allTeams } = useTeam();
  const [query, setQuery] = useState('');
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Each search can finish independently. Undefined is pending, null is a failed request.
  const [tickets, setTickets] = useState<Ticket[] | null>();
  const [issues, setIssues] = useState<RedmineIssue[] | null>();
  const term = query.trim();
  const searchable = shouldSearchServer(term);

  useEffect(() => {
    setTickets(undefined);
    setIssues(undefined);
    if (!searchable || disabled) return;
    let current = true;
    const timer = window.setTimeout(
      () => {
        void ticketApi.search(term).then(
          (result) => current && setTickets(result.tickets),
          () => current && setTickets(null),
        );
        if (includeRedmine) {
          void redmineApi.issues.search(term).then(
            (result) => current && setIssues(result.connected ? result.issues : []),
            () => current && setIssues(null),
          );
        }
      },
      isCompleteQuery(term) ? 0 : SEARCH_DEBOUNCE_MS,
    );
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [term, searchable, includeRedmine, disabled]);

  const matches = [
    ...(tickets ?? []).map((ticket) => {
      const team = allTeams.find((item) => item.id === ticket.teamId);
      return {
        key: ticketKey('huddle', ticket.id),
        label: text.missedHuddleLabel(planTicketName(ticket, team), team?.name),
      };
    }),
    ...(includeRedmine ? (issues ?? []) : []).map((issue) => ({
      key: ticketKey('redmine', issue.id),
      label: text.missedRedmineLabel(issue.id, issue.subject, issue.project?.name),
    })),
  ];
  const available = matches.filter((match) => !existingKeys.includes(match.key));
  const pending = tickets === undefined || (includeRedmine && issues === undefined);
  const failed = [
    ...(tickets === null ? [text.missedHuddle] : []),
    ...(includeRedmine && issues === null ? [text.missedRedmine] : []),
  ];

  const add = async (key: string) => {
    if (adding || disabled || existingKeys.includes(key)) return;
    setAdding(true);
    setError(null);
    try {
      await onAdd(key);
      setQuery('');
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : text.missedAddFailed);
    } finally {
      setAdding(false);
    }
  };

  return (
    <div className="session-log-missed-ticket flex min-w-0 flex-col gap-2">
      {(error || failed.length > 0) && (
        <Alert variant="danger">
          <AlertDescription>{error ?? text.missedSearchFailed(failed.join(', '))}</AlertDescription>
        </Alert>
      )}
      <Autocomplete
        size="sm"
        label={text.addMissedTicket}
        placeholder={text.missedPlaceholder}
        value={query}
        disabled={disabled || adding}
        items={available}
        getItemKey={(match) => match.key}
        renderItem={(match) => <span className="break-words">{match.label}</span>}
        clearOnSelect={false}
        onValueChange={(value) => {
          setError(null);
          setQuery(value);
        }}
        onSelect={(match) => void add(match.key)}
        inputProps={{
          autoComplete: 'off',
          // Selecting a search result must never invoke the dialog’s permanent send shortcut.
          onKeyDown: (event) => {
            if (event.key === 'Enter') event.stopPropagation();
          },
        }}
        emptyMessage={
          !searchable ? (
            text.missedShortQuery
          ) : pending ? (
            <Spinner size="sm" label={text.missedSearching} />
          ) : failed.length ? null : matches.length ? (
            text.missedAlreadyAdded
          ) : (
            text.missedNoResults
          )
        }
      />
      {adding && <Spinner size="sm" label={text.missedAdding} />}
    </div>
  );
}
