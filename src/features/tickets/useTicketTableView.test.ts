import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import type { UnifiedTicket } from './sources';
import { useTicketTableView } from './useTicketTableView';

const team = (id: string) => [{ value: `huddle:${id}`, label: `Team ${id}` }];

describe('useTicketTableView team default', () => {
  it('starts on the default team filter', () => {
    const { result } = renderHook(() => useTicketTableView([], [], team('1')));
    expect(result.current.filters.containers).toEqual(['huddle:1']);
  });

  it('names the default team for the filter menu', () => {
    const { result } = renderHook(() => useTicketTableView([], [], team('1')));
    expect(result.current.defaultContainers).toEqual(team('1'));
  });

  it('follows a team switch', () => {
    const { result, rerender } = renderHook(
      ({ containers }) => useTicketTableView([], [], containers),
      { initialProps: { containers: team('1') } },
    );
    rerender({ containers: team('2') });
    expect(result.current.filters.containers).toEqual(['huddle:2']);
  });

  it('drops the selection when the team changes', () => {
    const ticket = { key: 'huddle:1' } as UnifiedTicket;
    const { result, rerender } = renderHook(
      ({ containers }) => useTicketTableView([ticket], [], containers),
      { initialProps: { containers: team('1') } },
    );
    act(() => result.current.onSelectedChange(ticket, true));
    expect(result.current.selectedKeys.size).toBe(1);
    rerender({ containers: team('2') });
    expect(result.current.selectedKeys.size).toBe(0);
  });

  it('keeps a filter the user cleared', () => {
    const { result, rerender } = renderHook(
      ({ containers }) => useTicketTableView([], [], containers),
      { initialProps: { containers: team('1') } },
    );
    act(() => result.current.clearFilters());
    rerender({ containers: team('1') });
    expect(result.current.filters.containers).toEqual([]);
  });
});
