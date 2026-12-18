/**
 * The brief Undo after a standup, team conversation or direct conversation
 * is started by hand (#967). One toast for all three: the server says how long
 * the start can be undone (`undoWindowMs`, only on a start that can be), and
 * refuses with its own reason once someone has posted or the window has passed.
 */
import { useToast } from '@mieweb/ui';
import { useCallback, useEffect, useRef } from 'react';

import { huddleApi, type HuddleConversation } from '@lib/api';

import { composerErrorMessage } from './composerErrors';

/** User-facing text for the Undo offer, kept in one place for translation. */
export const UNDO_TEXT = {
  undo: 'Undo',
  standupStarted: 'Standup started',
  conversationCreated: (name: string) => `Created “${name}”`,
  directStarted: (name: string) => `Started a direct message with ${name}`,
  undone: 'Undone',
  failed: 'Could not undo. Try again.',
} as const;

/**
 * Returns a function that offers Undo for `started`, with `message` as the
 * toast's text. It offers nothing for a start the server says can't be undone,
 * such as a direct conversation that already existed. `onUndone` runs after a
 * successful undo, to refresh whatever showed the conversation.
 */
export function useUndoOffer(onUndone: (undone: HuddleConversation) => void | Promise<void>) {
  const toast = useToast();
  // The toast outlives the render that offered it: call the latest handler.
  const latest = useRef(onUndone);
  useEffect(() => {
    latest.current = onUndone;
  });

  return useCallback(
    (started: HuddleConversation, message: string) => {
      if (!started.undoWindowMs) return;
      const offerId: string = toast.toast({
        message,
        duration: started.undoWindowMs,
        action: {
          label: UNDO_TEXT.undo,
          onClick: () => {
            // Pressed once: the offer is spent whether or not the undo works.
            toast.dismiss(offerId);
            void (async () => {
              try {
                await huddleApi.undoStart(started.id);
              } catch (err) {
                toast.error(composerErrorMessage(err, UNDO_TEXT.failed));
                return;
              }
              toast.toast({ message: UNDO_TEXT.undone });
              await latest.current(started);
            })();
          },
        },
      });
    },
    [toast],
  );
}
