/**
 * The session time log card on the Clock page (#981), for the session just
 * clocked out with no Redmine ticket in it: "Log your session's time". A
 * session with Redmine tickets goes to Redmine with the rest of its day, from
 * `UnsentRedmineDays`.
 */
import React from 'react';

import { GithubTimeLogCard } from './GithubTimeLogCard';
import { useSessionLog } from './useSessionLog';

export const SessionTimeLog: React.FC<{ clockEventId: string }> = ({ clockEventId }) => {
  const log = useSessionLog({ clockEventId, cutAt: null });
  const isRedmine = log.period?.interface === 'redmine' && log.rows.some((row) => row.redmine);
  if (!log.period || log.rows.length === 0 || isRedmine) return null;
  return <GithubTimeLogCard log={log} />;
};
