/**
 * Whether the user's team times its tickets (#915), for every timer button to
 * read without each caller passing it down. `TicketStartProvider` provides it
 * from the team's resolved `ticketTimers` setting; outside it, timers are on.
 */
import { createContext, useContext } from 'react';

export const TicketTimersOnContext = createContext(true);

export const useTicketTimersOn = () => useContext(TicketTimersOnContext);
