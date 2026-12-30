import { createPulseCaptureAction } from '@mieweb/ui/pulse';
import { useEffect, useRef, useState } from 'react';

import { usePermissionPrePrompt } from '../pulse-embed/PermissionPrePrompt';
import { usePulseStart } from '../pulse-embed/PulseRecordButton';
import { RECORD_TEXT } from '../pulse-embed/recordStrings';
import { usePulseEmbed } from '../pulse-embed/usePulseEmbed';

/** Sending from Pulse posts the video separately. The composer keeps its draft. */
export function useHuddlePulseCapture(
  target: { teamId: string; conversationId?: string } | null,
  label: string,
  threadId: string | undefined,
) {
  const { decision, place } = usePulseStart(target && { type: 'huddle.post', ...target, label });
  const { open, isOpen } = usePulseEmbed();
  const { beforeRecord, prompt } = usePermissionPrePrompt();
  const context = decision.mode === 'embed' ? place?.context : null;
  const opening = useRef(false);

  // A changed destination, thread or permission invalidates a pending
  // Continue, even if the writer later comes back to the original thread.
  const scope = context && !isOpen ? `${threadId}|${context.key}` : null;
  const [promptScope, setPromptScope] = useState<string | null>(null);
  useEffect(() => setPromptScope(null), [scope]);

  if (!context) return null;
  const action = createPulseCaptureAction({
    label: RECORD_TEXT.record,
    run: () => {
      if (!scope || opening.current) return;
      const trigger = document.activeElement;
      setPromptScope(scope);
      beforeRecord(() => {
        setPromptScope(null);
        opening.current = true;
        void open({ entry: 'record', context }).finally(() => {
          opening.current = false;
          if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus();
        });
      });
    },
  });
  return {
    ribbon: { defaultMode: 'docked' as const, extraCaptures: [action] },
    prompt: scope && promptScope === scope ? prompt : null,
    contextKey: context.key,
  };
}
