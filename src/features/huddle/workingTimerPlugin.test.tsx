import { cleanup, render, screen } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { WorkingTimersProvider, withWorkingTimer } from './workingTimerPlugin';

vi.mock('@mieweb/ui/components/SuperChat', () => ({
  useTextRenderContext: () => ({ messageId: 'post-1' }),
}));

afterEach(cleanup);

const Plain = (props: Record<string, unknown>) => (
  <a href={props.href as string}>{props.children as React.ReactNode}</a>
);
const { a: Link } = withWorkingTimer({ name: 'test', components: { a: Plain } }).components as {
  a: React.ComponentType<Record<string, unknown>>;
};

function renderLink(href: string, text: string) {
  const node = { type: 'element', children: [{ type: 'text', value: text }] };
  render(
    <WorkingTimersProvider value={new Map([['post-1', { startTime: 0, endTime: 60_000 }]])}>
      <Link href={href} node={node}>
        {text}
      </Link>
    </WorkingTimersProvider>,
  );
}

describe('withWorkingTimer', () => {
  it('puts the stint time beside the ticket link', () => {
    renderLink('/app/tickets/abc', 'PM-4101');
    expect(screen.getByLabelText('Time on PM-4101, stopped')).toBeTruthy();
  });

  it('leaves the linked GitHub work under the update alone (#981)', () => {
    renderLink('https://github.com/mieweb/timehuddle/pull/983', 'mieweb/timehuddle#983');
    expect(screen.getByRole('link', { name: 'mieweb/timehuddle#983' })).toBeTruthy();
    expect(screen.queryByLabelText(/Time on/)).toBeNull();
  });
});
