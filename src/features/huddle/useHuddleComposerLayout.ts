import { useMediaQuery } from '@mieweb/ui';
import { useLayoutEffect, useRef, useState, type UIEvent } from 'react';

// SuperChat's useStickToBottom treats the last 100px as pinned to the latest post.
const PINNED_DISTANCE = 100;

/** On phones, leave just the Huddle input while reading earlier messages (#1006). */
export function useHuddleComposerLayout(
  teamId: string | null,
  conversationId: string | undefined,
  disabled: boolean,
) {
  const phone = useMediaQuery('(max-width: 767px)');
  const enabled = phone && !disabled;
  const [compact, setCompact] = useState(false);
  const scrollFrame = useRef(0);
  const returningToLatest = useRef<HTMLElement | null>(null);

  useLayoutEffect(() => {
    setCompact(false);
    return () => {
      cancelAnimationFrame(scrollFrame.current);
      returningToLatest.current = null;
    };
  }, [teamId, conversationId, enabled]);

  useLayoutEffect(() => {
    cancelAnimationFrame(scrollFrame.current);
    const thread = returningToLatest.current;
    if (!thread) return;
    returningToLatest.current = null;

    // A jump or manual scroll reached the end of the taller viewport. Keep
    // the last post visible after the controls return and ChatComposer's
    // ResizeObserver remeasures a multiline draft on the following frame.
    let frame = 0;
    const observer = new ResizeObserver(() => {
      observer.disconnect();
      frame = requestAnimationFrame(() => {
        thread.scrollTop = thread.scrollHeight;
      });
    });
    observer.observe(thread);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [compact, teamId, conversationId, enabled]);

  function onScrollCapture(event: UIEvent<HTMLElement>) {
    const thread = event.target;
    if (!(thread instanceof HTMLElement) || thread.dataset.slot !== 'superchat-thread') return;
    // Let SuperChat process the scroll before changing its viewport height.
    cancelAnimationFrame(scrollFrame.current);
    scrollFrame.current = requestAnimationFrame(() => {
      const gap = thread.scrollHeight - thread.clientHeight - thread.scrollTop;
      if (compact) {
        if (gap <= 1) {
          returningToLatest.current = thread;
          setCompact(false);
        }
        return;
      }

      // Leave SuperChat's pinned zone clear even after the viewport grows.
      // Otherwise the collapse itself can hide the jump-to-latest button.
      if (gap <= PINNED_DISTANCE) return;
      const composer = thread
        .closest('[data-slot="superchat"]')
        ?.querySelector<HTMLElement>(':scope > [data-slot="chat-composer"]');
      if (!composer || gap <= PINNED_DISTANCE + composer.offsetHeight) return;
      // Keep portaled menus and the stop button for a live recording reachable.
      if (
        composer.matches(':focus-within') ||
        composer.querySelector('[aria-expanded="true"], [data-capture-action][aria-pressed="true"]')
      )
        return;
      setCompact(true);
    });
  }

  function expand() {
    cancelAnimationFrame(scrollFrame.current);
    setCompact(false);
  }

  return {
    compact: enabled && compact,
    onScrollCapture: enabled ? onScrollCapture : undefined,
    expand,
  };
}
