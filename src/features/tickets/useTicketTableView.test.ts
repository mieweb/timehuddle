import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { useTicketTableView } from './useTicketTableView';

describe('useTicketTableView team default', () => {
  it('starts on the default team filter', () => {
    const { result } = renderHook(() => useTicketTableView([], [], ['huddle:team1']));
    expect(result.current.filters.containers).toEqual(['huddle:team1']);
  });

  it('follows a team switch', () => {
    const { result, rerender } = renderHook(
      ({ containers }) => useTicketTableView([], [], containers),
      { initialProps: { containers: ['huddle:team1'] } },
    );
    rerender({ containers: ['huddle:team2'] });
    expect(result.current.filters.containers).toEqual(['huddle:team2']);
  });

  it('keeps a filter the user cleared', () => {
    const { result, rerender } = renderHook(
      ({ containers }) => useTicketTableView([], [], containers),
      { initialProps: { containers: ['huddle:team1'] } },
    );
    act(() => result.current.clearFilters());
    rerender({ containers: ['huddle:team1'] });
    expect(result.current.filters.containers).toEqual([]);
  });
});
