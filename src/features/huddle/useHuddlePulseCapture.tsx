import { createPulseAppCaptureAction, createPulseCaptureAction } from '@mieweb/ui/pulse';
import { useEffect, useRef, useState } from 'react';

import { usePermissionPrePrompt } from '../pulse-embed/PermissionPrePrompt';
import { UnsentHereLink, usePulseStart } from '../pulse-embed/PulseRecordButton';
import { RECORD_TEXT } from '../pulse-embed/recordStrings';
import { usePulseEmbed } from '../pulse-embed/usePulseEmbed';
import { PulseUploadFeedback } from '../pulse-upload/PulseButton';
import { PulseIcon } from '../pulse-upload/PulseIcon';
import { PulseUploadModal } from '../pulse-upload/PulseUploadModal';
import { usePulseUpload } from '../pulse-upload/usePulseUpload';

type Target = { teamId: string; conversationId?: string };

/** Both paths post a video separately and leave the message draft untouched. */
export function useHuddlePulseCapture(
  target: Target | null,
  label: string,
  threadId: string | undefined,
  { disabled, prepare, onSettled }: { disabled: boolean; prepare: boolean; onSettled: () => void },
) {
  const recorder = useHuddleRecorder(disabled ? null : target, label, threadId);
  // The ribbon and its overflow menu share a single reservation and QR window.
  // Only prepare a link when this conversation can actually receive a post.
  const upload = usePulseUpload(
    { kind: 'huddle', ...(target ?? { teamId: '' }) },
    { prepare: !!target && !disabled && prepare, onSettled },
  );
  if (!target) return null;
  const app = createPulseAppCaptureAction({
    label: RECORD_TEXT.postWithPulse,
    icon: <PulseIcon className="h-4" />,
    disabled: disabled || upload.reserving,
    run: () => void upload.start(),
  });
  return {
    ribbon: {
      defaultMode: 'docked' as const,
      extraCaptures: recorder ? [recorder.action, app] : [app],
    },
    feedback: (
      <>
        <PulseUploadFeedback pulse={upload} />
        <PulseUploadModal
          open={upload.modalOpen}
          onClose={upload.closeModal}
          link={upload.link?.url ?? null}
          destination={upload.destination}
          status={upload.status}
        />
        {recorder && <UnsentHereLink key={recorder.contextKey} contextKey={recorder.contextKey} />}
        {recorder?.prompt}
      </>
    ),
  };
}

/** Only offer the in-app camera when PulseKit can record for this destination. */
function useHuddleRecorder(target: Target | null, label: string, threadId: string | undefined) {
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
    action,
    prompt: scope && promptScope === scope ? prompt : null,
    contextKey: context.key,
  };
}
