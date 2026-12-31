import { createFakePulse } from '@mieweb/pulse-embed/testing';
import { ChatComposer } from '@mieweb/ui';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { videoApi } from '../../lib/api';
import { markPrePromptSeen, resetPrePromptForTests } from '../pulse-embed/PermissionPrePrompt';
import { RECORD_TEXT } from '../pulse-embed/recordStrings';
import { PULSE_EMBED_OFF, PulseEmbedContext, type PulseEmbed } from '../pulse-embed/usePulseEmbed';
import { useHuddlePulseCapture } from './useHuddlePulseCapture';

vi.mock('../../lib/device', () => ({ isNativeApp: () => true, isMobileBrowser: () => false }));

function Composer({ destination, thread }: { destination: string | null; thread: string }) {
  const capture = useHuddlePulseCapture(
    destination ? { teamId: 'T1', conversationId: destination } : null,
    'Group',
    thread,
    { disabled: false, prepare: false, onSettled: vi.fn() },
  );
  return (
    <>
      <ChatComposer captureRibbon={capture?.ribbon} />
      {capture?.feedback}
    </>
  );
}

const camera = () =>
  within(screen.getByRole('toolbar', { name: 'Record and capture' })).getByRole('button', {
    name: RECORD_TEXT.record,
  });

describe('Huddle capture ribbon', () => {
  const open = vi.fn<PulseEmbed['open']>();
  let embed: PulseEmbed;
  beforeEach(async () => {
    resetPrePromptForTests();
    localStorage.clear();
    open.mockReset().mockResolvedValue(null);
    const fake = createFakePulse();
    embed = {
      ...PULSE_EMBED_OFF,
      status: 'ready',
      info: await fake.client.getInfo(),
      teams: { T1: { pulseInApp: true, pulseClockInOut: false, pulseSharedDevice: false } },
      types: [
        {
          id: 'huddle.post',
          version: 1,
          targetKind: 'huddle',
          title: 'Post',
          sendLabel: null,
          prompt: null,
          limits: null,
          requireName: false,
          clock: null,
          requireOnline: false,
          confirmSend: false,
          maxBytes: 524288000,
        },
      ],
      open,
    };
    fake.dispose();
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  const composer = (destination: string | null, thread = 'conversation:C1') => (
    <PulseEmbedContext.Provider value={embed}>
      <Composer destination={destination} thread={thread} />
    </PulseEmbedContext.Provider>
  );

  it('keeps the standalone app available without PulseKit and shows a failed reservation', async () => {
    embed = PULSE_EMBED_OFF;
    const reserve = vi.spyOn(videoApi, 'reserve').mockRejectedValue(new Error('Standup closed'));
    render(composer('C1'));
    const ribbon = within(screen.getByRole('toolbar', { name: 'Record and capture' }));
    expect(ribbon.queryByRole('button', { name: RECORD_TEXT.record })).toBeNull();
    const app = ribbon.getByRole('button', {
      name: RECORD_TEXT.postWithPulse,
    }) as HTMLButtonElement;
    fireEvent.click(app);
    expect(app.disabled).toBe(true);
    expect(await screen.findByText('Standup closed')).toBeTruthy();
    expect(reserve).toHaveBeenCalledWith({ kind: 'huddle', teamId: 'T1', conversationId: 'C1' });
    expect(app.disabled).toBe(false);
    expect(open).not.toHaveBeenCalled();
  });

  it('drops a stale permission prompt after changing or locking the destination', async () => {
    const { rerender } = render(composer('C1'));
    fireEvent.click(camera());
    expect(screen.getByRole('dialog')).toBeTruthy();
    rerender(composer('C2'));
    expect(screen.queryByRole('dialog')).toBeNull();
    rerender(composer('C1'));
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(camera());
    rerender(composer('C1', 'conversation:C2'));
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(camera());
    rerender(composer(null, 'conversation:C2'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('button', { name: RECORD_TEXT.record })).toBeNull();
    expect(open).not.toHaveBeenCalled();

    rerender(composer('C2'));
    fireEvent.click(camera());
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: RECORD_TEXT.prePrompt.continue }));
    });
    expect(open).toHaveBeenCalledTimes(1);
    expect(open.mock.calls[0][0]).toMatchObject({
      entry: 'record',
      context: {
        key: 'huddle:t1:c2',
        data: {
          type: 'huddle.post',
          target: { kind: 'huddle', teamId: 'T1', conversationId: 'C2' },
        },
      },
    });
  });

  it('ignores repeated taps while a recorder is opening and hides the action when paused', () => {
    markPrePromptSeen();
    open.mockReturnValue(new Promise(() => {}));
    const { rerender } = render(composer('C1'));
    fireEvent.click(camera());
    fireEvent.click(camera());
    expect(open).toHaveBeenCalledTimes(1);
    embed = { ...embed, runtimePaused: true };
    rerender(composer('C1'));
    expect(screen.queryByRole('button', { name: RECORD_TEXT.record })).toBeNull();
  });
});
