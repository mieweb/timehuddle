import { act, cleanup, render, renderHook } from '@testing-library/react';
import { SuperChatInbox, type SuperChatConversation } from '@mieweb/ui/components/SuperChat';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

import { findConversationHeader, findListHeader, useIsShown } from './useInboxSlot';

// SuperChat reads layout APIs jsdom doesn't implement.
beforeAll(() => {
  class NoopObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  globalThis.ResizeObserver ??= NoopObserver as unknown as typeof ResizeObserver;
  globalThis.IntersectionObserver ??= NoopObserver as unknown as typeof IntersectionObserver;
  Element.prototype.scrollTo ??= () => {};
  Element.prototype.scrollIntoView ??= () => {};
  window.matchMedia ??= (query: string) =>
    ({
      matches: false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      onchange: null,
      dispatchEvent: () => false,
    }) as MediaQueryList;
});

afterEach(cleanup);

const conversation: SuperChatConversation = {
  id: 'c1',
  title: 'Today',
  participants: [{ id: 'u1', kind: 'human', name: 'Test User' }],
  thread: [{ id: 'm1', participantId: 'u1', text: 'Hello', time: new Date(2026, 9, 1, 9) }],
  lastActivity: new Date(2026, 9, 1, 9),
};

function renderInbox() {
  const { container } = render(
    <SuperChatInbox
      conversations={[conversation]}
      currentParticipantId="u1"
      onMessageSent={() => {}}
    />,
  );
  return container;
}

// This pins the internal SuperChat markup the Huddle page portals into. If it
// fails after a @mieweb/ui change, the filters would have silently vanished:
// update the selector, or switch to the new slot prop (see
// docs/superchat-inbox-gaps.md).
describe('SuperChatInbox portal targets', () => {
  it('finds the conversation list header', () => {
    const header = findListHeader(renderInbox());
    expect(header).not.toBeNull();
    expect(header?.closest('[data-slot="superchat-conversations"]')).not.toBeNull();
  });

  it('finds the open conversation header', () => {
    const header = findConversationHeader(renderInbox());
    expect(header).not.toBeNull();
    expect(header?.tagName).toBe('HEADER');
  });
});

describe('useIsShown', () => {
  it('follows whether the element is on screen, as a phone hides the conversation pane', () => {
    let report: (entry: { isIntersecting: boolean }) => void = () => {};
    const original = globalThis.IntersectionObserver;
    globalThis.IntersectionObserver = class {
      constructor(cb: (entries: { isIntersecting: boolean }[]) => void) {
        report = (entry) => cb([entry]);
      }
      observe() {}
      disconnect() {}
    } as unknown as typeof IntersectionObserver;
    try {
      const el = document.createElement('div');
      const { result } = renderHook(() => useIsShown(el));
      expect(result.current).toBe(false);
      act(() => report({ isIntersecting: true }));
      expect(result.current).toBe(true);
      act(() => report({ isIntersecting: false }));
      expect(result.current).toBe(false);
    } finally {
      globalThis.IntersectionObserver = original;
    }
  });
});
