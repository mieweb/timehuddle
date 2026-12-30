import type { FlowResult, PulseClient, PulseContext } from '@mieweb/pulse-embed';
import { createFakePulse, type FakePulseHandle } from '@mieweb/pulse-embed/testing';
import { ToastProvider, useToast } from '@mieweb/ui';
import { act, cleanup, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PulseUploadTypesList } from '../../lib/api';
import { useHuddleRefreshRequests } from '../../lib/huddleRefresh';
import { RouterProvider, useRouter } from '../../ui/router';
import { namespaceOf, owePurge, owedPurges } from './namespaces';
import { pulsePlace } from './place';
import { cssColorToHex, PulseEmbedProvider, pulseConfigureOptions } from './PulseEmbedProvider';
import {
  resetPulseAccount,
  setPulseAccount,
  type PulseEmbed,
  usePulseDrafts,
  usePulseEmbed,
  useQueuedNavigate,
} from './usePulseEmbed';

const context: PulseContext = { key: 'ticket:abc', kind: 'ticket', id: 'abc', label: 'Fix login' };

const on = { pulseInApp: true, pulseClockInOut: false, pulseSharedDevice: false };
const off = { pulseInApp: false, pulseClockInOut: false, pulseSharedDevice: false };

const typesList = (over: Partial<PulseUploadTypesList> = {}): PulseUploadTypesList => ({
  types: [],
  runtimePaused: false,
  teams: { t1: on },
  ...over,
});

const noServices = {
  getUploadTarget: () => Promise.reject({ code: 'host.unavailable', message: 'test' }),
  refreshUploadToken: () => Promise.reject({ code: 'host.unavailable', message: 'test' }),
};

const methods = (fake: FakePulseHandle) => fake.calls.map((c) => c.method);
const count = (fake: FakePulseHandle, method: string) =>
  fake.calls.filter((c) => c.method === method).length;

/** Lets the provider's start sequence (a chain of awaited calls) run out. */
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 30)));

let embed: PulseEmbed;
function Probe({ drafts = false }: { drafts?: boolean }) {
  embed = usePulseEmbed();
  const { drafts: rows } = usePulseDrafts(drafts ? {} : null);
  return (
    <p data-testid="probe" data-status={embed.status}>
      {rows.length}
    </p>
  );
}

function mount(
  client: PulseClient,
  options: { loadTypes?: () => Promise<PulseUploadTypesList>; drafts?: boolean } = {},
) {
  const loadTypes = vi.fn(options.loadTypes ?? (() => Promise.resolve(typesList())));
  render(
    <PulseEmbedProvider enabled client={client} services={noServices} loadTypes={loadTypes}>
      <Probe drafts={options.drafts} />
    </PulseEmbedProvider>,
  );
  return { loadTypes };
}

const status = () => screen.getByTestId('probe').getAttribute('data-status');

describe('PulseEmbedProvider', () => {
  let fakes: FakePulseHandle[] = [];
  const fakePulse = (...args: Parameters<typeof createFakePulse>) => {
    const fake = createFakePulse(...args);
    fakes.push(fake);
    return fake;
  };

  beforeEach(() => {
    resetPulseAccount();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    cleanup();
    fakes.forEach((f) => f.dispose());
    fakes = [];
    vi.restoreAllMocks();
  });

  it('configures, then sets the account, before the first read of drafts', async () => {
    const fake = fakePulse({ account: null });
    void setPulseAccount('u1');
    mount(fake.client, { drafts: true });

    await vi.waitFor(() => expect(methods(fake)).toContain('listDrafts'));
    const order = methods(fake);
    const configure = order.indexOf('configure');
    const setAccount = order.indexOf('setAccount');
    expect(configure).toBeGreaterThanOrEqual(0);
    expect(setAccount).toBeGreaterThan(configure);
    expect(order.indexOf('listDrafts')).toBeGreaterThan(setAccount);
    expect(fake.calls[setAccount].args).toMatchObject({ userId: 'u1' });
    expect(fake.calls[configure].args).toMatchObject({
      hostId: 'com.mieweb.timehuddle',
      hostName: 'TimeHuddle',
      uploadMode: 'pulse',
      policy: { allowShare: true, allowSaveToPhotos: true },
      captions: { autoDownload: 'wifi' },
    });
    expect(status()).toBe('ready');
  });

  it.each([
    { type: 'huddle.post', teamId: 't1', conversationId: 'standup' },
    { type: 'clock.plan', teamId: 't1', postDate: '2026-12-28' },
    { type: 'clock.wrapup', teamId: 't1', postDate: '2026-12-28', clockEventId: 'event' },
  ] as const)(
    'refreshes Huddle once when $type lands, after the recorder closes',
    async (input) => {
      const fake = fakePulse({ flows: [{ result: 'sent' }] });
      void setPulseAccount('u1');
      mount(fake.client);
      const refresh = vi.fn();
      renderHook(() => useHuddleRefreshRequests(refresh));
      await vi.waitFor(() => expect(status()).toBe('ready'));
      const place = pulsePlace({ ...input, label: 'Standup' })!;
      await act(async () => {
        await embed.open({ entry: 'record', context: place.context });
      });
      const [{ id }] = fake.drafts();
      act(() => fake.transition(id, { type: 'delivering' }));
      await settle();
      expect(refresh).not.toHaveBeenCalled();

      act(() => fake.transition(id, { type: 'delivered', outcome: 'done' }));
      await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
      act(() => fake.emit('draftsChanged', { namespace: 'test', ids: [id] }));
      await settle();
      expect(refresh).toHaveBeenCalledTimes(1);
    },
  );

  it('picks up an outbox retry when Huddle resumes, without opening the recorder', async () => {
    const huddle = pulsePlace({ type: 'huddle.post', teamId: 't1', label: 'Team' })!;
    const fake = fakePulse({
      drafts: [{ ...draftSeed('d1'), context: huddle.context, state: 'ready' }],
    });
    void setPulseAccount('u1');
    mount(fake.client);
    await vi.waitFor(() => expect(status()).toBe('ready'));
    await act(async () => {
      await fake.client.upload('d1');
      fake.transition('d1', { type: 'failed' });
    });
    await settle();
    const refresh = vi.fn();
    const feed = renderHook(() => useHuddleRefreshRequests(refresh));
    expect(refresh).not.toHaveBeenCalled();
    feed.unmount();
    await act(async () => {
      await fake.client.upload('d1');
      fake.transition('d1', { type: 'delivered', outcome: 'done' });
    });
    await settle();
    renderHook(() => useHuddleRefreshRequests(refresh));
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('does not refresh Huddle for a kept video or a delivery elsewhere', async () => {
    const fake = fakePulse({ flows: [{ result: 'sent' }] });
    void setPulseAccount('u1');
    mount(fake.client);
    const refresh = vi.fn();
    renderHook(() => useHuddleRefreshRequests(refresh));
    await vi.waitFor(() => expect(status()).toBe('ready'));
    const huddle = pulsePlace({ type: 'huddle.post', teamId: 't1', label: 'Team' })!;
    const ticket = pulsePlace({ type: 'ticket.video', ticketId: 'abc', label: 'Fix' })!;
    await act(async () => {
      await embed.open({ entry: 'record', context: huddle.context });
      await embed.open({ entry: 'record', context: ticket.context });
    });
    expect(fake.drafts()).toHaveLength(2);
    for (const draft of fake.drafts()) {
      const outcome = draft.context?.key === huddle.context.key ? 'kept' : 'done';
      act(() => fake.transition(draft.id, { type: 'delivered', outcome }));
    }
    await settle();
    expect(refresh).not.toHaveBeenCalled();
  });

  it('reads nothing while no one is signed in', async () => {
    const fake = fakePulse({ account: null });
    mount(fake.client, { drafts: true });
    await settle();
    expect(methods(fake)).toContain('configure');
    expect(methods(fake)).not.toContain('setAccount');
    expect(methods(fake)).not.toContain('listDrafts');
    expect(status()).toBe('starting');
  });

  it("purges a deleted account's videos it still owes, at the next start, and forgets the debt", async () => {
    localStorage.clear();
    owePurge('com.mieweb.timehuddle-gone');
    const fake = fakePulse();
    void setPulseAccount('u1');
    mount(fake.client);
    await vi.waitFor(() => expect(owedPurges()).toEqual([]));
    expect(fake.calls).toContainEqual({
      method: 'purge',
      args: { namespace: 'com.mieweb.timehuddle-gone' },
    });
    // setAccount's namespace is remembered, for a later deletion of this account.
    expect(namespaceOf('u1')).toEqual(expect.any(String));
  });

  it('drops the owed delete of the person who signs back in, and keeps their videos', async () => {
    localStorage.clear();
    const fake = fakePulse({ drafts: [{ id: 'd1', state: 'draft' } as never] });
    void setPulseAccount('u1');
    mount(fake.client);
    await vi.waitFor(() => expect(namespaceOf('u1')).toEqual(expect.any(String)));
    cleanup();
    // Their shared-phone session ended and its delete failed: owed.
    owePurge(namespaceOf('u1')!);
    resetPulseAccount();
    void setPulseAccount('u1');
    mount(fake.client);
    await vi.waitFor(() => expect(owedPurges()).toEqual([]));
    expect(fake.calls.filter((c) => c.method === 'purge')).toEqual([]);
  });

  it('a kept take says "Saved to Unsent videos" with View, which opens the Media page', async () => {
    const fake = fakePulse({ flows: [{ result: 'kept' }] });
    void setPulseAccount('u1');
    let toasts: { message: unknown; action?: { label: string; onClick: () => void } }[] = [];
    let path = '';
    function Toasts() {
      toasts = useToast().toasts;
      path = useRouter().pathname;
      return null;
    }
    window.history.replaceState(null, '', '/app/tickets');
    render(
      <RouterProvider>
        <ToastProvider>
          <Toasts />
          <PulseEmbedProvider
            enabled
            client={fake.client}
            services={noServices}
            loadTypes={() => Promise.resolve(typesList())}
          >
            <Probe />
          </PulseEmbedProvider>
        </ToastProvider>
      </RouterProvider>,
    );
    await vi.waitFor(() => expect(status()).toBe('ready'));
    await act(async () => {
      await embed.open({ entry: 'record', context });
    });
    const kept = toasts.find((t) => t.message === 'Saved to Unsent videos');
    expect(kept?.action?.label).toBe('View');
    act(() => kept!.action!.onClick());
    expect(path).toBe('/app/media');
  });

  it('drains the inbox after a reload and acknowledges each result once', async () => {
    // A flow ends while the WebView reloads: the result is in the inbox and
    // retained as a flowResult event for the next page (a capgo reload).
    const fake = fakePulse({ flows: [{ result: 'kept', afterMs: 20 }] });
    void fake.client.record(context);
    await vi.waitFor(async () => expect(await fake.client.isOpen()).toBe(true));
    const page = fake.reload();
    await fake.idle();
    expect(await page.pendingResults()).toHaveLength(1);

    void setPulseAccount('u1');
    mount(page);
    await vi.waitFor(() => expect(count(fake, 'acknowledge')).toBe(1));
    await settle();
    expect(count(fake, 'acknowledge')).toBe(1);
    expect(await page.pendingResults()).toEqual([]);
  });

  it('drains a result only the inbox holds (no reply, no event reached any page)', async () => {
    const fake = fakePulse({ flows: [{ result: 'kept' }] });
    fake.dropNextResult();
    void fake.client.record(context);
    await vi.waitFor(async () => expect(await fake.client.pendingResults()).toHaveLength(1));
    const page = fake.reload();

    void setPulseAccount('u1');
    mount(page);
    await vi.waitFor(() => expect(count(fake, 'acknowledge')).toBe(1));
    await settle();
    expect(count(fake, 'acknowledge')).toBe(1);
    expect(await page.pendingResults()).toEqual([]);
  });

  it('waits for a flow still open across a reload, then applies the account (busy is not an error)', async () => {
    // A capgo reload while Pulse is on screen: the new page's setAccount is
    // refused as busy until the flow ends.
    const fake = fakePulse({ flows: [{ result: 'kept', afterMs: 300 }] });
    void fake.client.record(context, { requestId: 'reload-open-1' });
    await vi.waitFor(async () => expect(await fake.client.isOpen()).toBe(true));
    const page = fake.reload();

    void setPulseAccount('u1');
    mount(page, { drafts: true });
    await vi.waitFor(() => expect(count(fake, 'setAccount')).toBe(1));
    await settle();
    expect(status()).toBe('starting');
    expect(embed.isOpen).toBe(true);
    expect(methods(fake)).not.toContain('listDrafts');

    await vi.waitFor(() => expect(status()).toBe('ready'), { timeout: 2000 });
    expect(count(fake, 'setAccount')).toBe(2);
    expect(embed.isOpen).toBe(false);
    await vi.waitFor(() => expect(methods(fake)).toContain('resumeOutbox'));
    await settle();
    // Usage is read only once this page's account is applied.
    const order = methods(fake);
    expect(order.indexOf('usage')).toBeGreaterThan(order.lastIndexOf('setAccount'));
    expect(count(fake, 'acknowledge')).toBe(1);
    expect(await page.pendingResults()).toEqual([]);
    expect(embed.usage).not.toBeNull();
    // Nothing reached the person as an error (reportError logs every one it shows).
    const shown = vi.mocked(console.warn).mock.calls.filter((args) => args[0] === '[pulse-embed]');
    expect(shown).toEqual([]);
  });

  it('applies the account once isOpen turns false when no flowResult reaches the page', async () => {
    const fake = fakePulse({ flows: [{ result: 'kept', afterMs: 200 }] });
    fake.dropNextResult();
    void fake.client.record(context, { requestId: 'reload-open-2' });
    await vi.waitFor(async () => expect(await fake.client.isOpen()).toBe(true));
    const page = fake.reload();

    void setPulseAccount('u1');
    mount(page);
    await vi.waitFor(() => expect(status()).toBe('ready'), { timeout: 3000 });
    await vi.waitFor(() => expect(count(fake, 'acknowledge')).toBe(1));
    await settle();
    expect(count(fake, 'acknowledge')).toBe(1);
    expect(await page.pendingResults()).toEqual([]);
    expect(embed.isOpen).toBe(false);
  });

  it('skips resumeOutbox, prewarm and cleanup while Pulse is paused for everyone', async () => {
    localStorage.clear();
    owePurge('com.mieweb.timehuddle-gone');
    const fake = fakePulse();
    void setPulseAccount('u1');
    const { loadTypes } = mount(fake.client, {
      loadTypes: () => Promise.resolve(typesList({ runtimePaused: true })),
    });
    await vi.waitFor(() => expect(loadTypes).toHaveBeenCalled());
    await settle();
    expect(methods(fake)).not.toContain('resumeOutbox');
    expect(methods(fake)).not.toContain('prewarm');
    expect(methods(fake)).not.toContain('purge');
    expect(methods(fake)).not.toContain('listNamespaces');
    // A deleted account's owed purge waits too.
    expect(owedPurges()).toEqual(['com.mieweb.timehuddle-gone']);
    // The catalog is still read: unsent videos stay visible.
    expect(methods(fake)).toContain('usage');
    expect(embed.runtimePaused).toBe(true);
  });

  it('a slow read answering after a newer one changes nothing and wakes nothing', async () => {
    const fake = fakePulse();
    void setPulseAccount('u1');
    let answerFirst: (list: PulseUploadTypesList) => void = () => {};
    let calls = 0;
    mount(fake.client, {
      loadTypes: () =>
        ++calls === 1
          ? new Promise<PulseUploadTypesList>((resolve) => (answerFirst = resolve))
          : Promise.resolve(typesList({ runtimePaused: true })),
    });
    await vi.waitFor(() => expect(calls).toBe(1));
    act(() => embed.refresh());
    await vi.waitFor(() => expect(embed.runtimePaused).toBe(true));
    await act(async () => answerFirst(typesList()));
    await settle();
    expect(embed.runtimePaused).toBe(true);
    expect(methods(fake)).not.toContain('resumeOutbox');
    expect(methods(fake)).not.toContain('prewarm');
  });

  it('still resumes the outbox with Pulse in the app off on every team (AD25)', async () => {
    const fake = fakePulse({
      drafts: [{ ...draftSeed('d1'), state: 'ready' }],
    });
    void setPulseAccount('u1');
    mount(fake.client, {
      loadTypes: () => Promise.resolve(typesList({ teams: { t1: off, t2: off } })),
    });
    await vi.waitFor(() => expect(methods(fake)).toContain('resumeOutbox'));
    await settle();
    // No record buttons, so nothing to prewarm for.
    expect(methods(fake)).not.toContain('prewarm');
    expect(methods(fake)).toContain('listNamespaces');
  });

  it('leaves the runtime unbound with no enabled teams and no unsent videos', async () => {
    const fake = fakePulse();
    void setPulseAccount('u1');
    mount(fake.client, {
      loadTypes: () => Promise.resolve(typesList({ teams: { t1: off } })),
    });
    await vi.waitFor(() => expect(methods(fake)).toContain('listNamespaces'));
    expect(embed.usage?.unsent).toBe(0);
    expect(methods(fake)).not.toContain('resumeOutbox');
    expect(methods(fake)).not.toContain('prewarm');
  });

  it('still resumes with no enabled teams if the catalog read failed', async () => {
    const fake = fakePulse();
    vi.spyOn(fake.client, 'usage').mockRejectedValue(new Error('catalog unavailable'));
    void setPulseAccount('u1');
    mount(fake.client, {
      loadTypes: () => Promise.resolve(typesList({ teams: { t1: off } })),
    });
    await vi.waitFor(() => expect(methods(fake)).toContain('resumeOutbox'));
    expect(methods(fake)).not.toContain('prewarm');
  });

  it('resumes and prewarms with the setting on', async () => {
    const fake = fakePulse();
    void setPulseAccount('u1');
    mount(fake.client);
    await vi.waitFor(() => expect(methods(fake)).toContain('prewarm'));
    expect(methods(fake)).toContain('resumeOutbox');
    expect(embed.surfacesVisible).toBe(true);
  });

  it('wakes nothing in the background until the server has answered', async () => {
    const fake = fakePulse();
    void setPulseAccount('u1');
    const { loadTypes } = mount(fake.client, {
      loadTypes: () => Promise.reject(new Error('offline')),
    });
    await vi.waitFor(() => expect(loadTypes).toHaveBeenCalled());
    await settle();
    expect(methods(fake)).not.toContain('resumeOutbox');
    // The person's own tap still opens: only a pause the server stated refuses it.
    expect(embed.runtimePaused).toBeNull();
    await act(async () => {
      expect(await embed.open({ entry: 'record', context })).not.toBeNull();
    });
  });

  it('refuses a flow while the server says Pulse is paused', async () => {
    const fake = fakePulse({ flows: [{ result: 'kept' }] });
    void setPulseAccount('u1');
    mount(fake.client, { loadTypes: () => Promise.resolve(typesList({ runtimePaused: true })) });
    await vi.waitFor(() => expect(embed.runtimePaused).toBe(true));
    await act(async () => {
      expect(await embed.open({ entry: 'record', context })).toBeNull();
    });
    expect(methods(fake)).not.toContain('open');
  });

  it('sets the account to null on sign-out', async () => {
    const fake = fakePulse({ account: null });
    void setPulseAccount('u1');
    mount(fake.client);
    await vi.waitFor(() => expect(status()).toBe('ready'));

    await act(() => setPulseAccount(null));
    const accounts = fake.calls.filter((c) => c.method === 'setAccount').map((c) => c.args);
    expect(accounts).toHaveLength(2);
    expect(accounts[1]).not.toHaveProperty('userId');
    expect(status()).toBe('starting');
  });

  it('keeps restart_required for the next person when they sign in before the new app mounts', async () => {
    // The runtime booted for u1 this load: switching to anyone else takes for
    // reads, but recording needs the app reopened.
    const fake = fakePulse({ account: null, flows: [{ result: 'kept' }] });
    const client = fake.client;
    const realSetAccount = client.setAccount.bind(client);
    client.setAccount = async (account) => {
      const applied = await realSetAccount(account);
      if (account?.userId === 'u2') throw { code: 'restart_required', message: 'test' };
      return applied;
    };

    void setPulseAccount('u1');
    const first = render(
      <PulseEmbedProvider
        enabled
        client={client}
        services={noServices}
        loadTypes={() => Promise.resolve(typesList())}
      >
        <Probe />
      </PulseEmbedProvider>,
    );
    await vi.waitFor(() => expect(status()).toBe('ready'));
    expect(embed.restartRequired).toBe(false);

    // Sign-out unmounts the app (AppLayout is keyed by the user); the next
    // person's sign-in reaches Pulse before their app has mounted.
    first.unmount();
    await act(() => setPulseAccount(null));
    await act(() => setPulseAccount('u2'));

    let toasts: string[] = [];
    function Toasts() {
      toasts = useToast().toasts.map((t) => String(t.message));
      return null;
    }
    render(
      <ToastProvider>
        <Toasts />
        <PulseEmbedProvider
          enabled
          client={client}
          services={noServices}
          loadTypes={() => Promise.resolve(typesList())}
        >
          <Probe />
        </PulseEmbedProvider>
      </ToastProvider>,
    );
    await vi.waitFor(() => expect(status()).toBe('ready'));
    expect(embed.restartRequired).toBe(true);
    expect(toasts).toContain('Close and reopen TimeHuddle to record');

    const opens = count(fake, 'open');
    await act(async () => {
      expect(await embed.open({ entry: 'record', context })).toBeNull();
    });
    expect(count(fake, 'open')).toBe(opens);
  });

  it('closes an open flow with reason "host" at logout, before forgetting the account', async () => {
    const fake = fakePulse({ flows: [{ result: 'kept', afterMs: 60_000 }] });
    void setPulseAccount('u1');
    mount(fake.client);
    await vi.waitFor(() => expect(status()).toBe('ready'));

    let result: Promise<FlowResult | null> = Promise.resolve(null);
    act(() => {
      result = embed.open({ entry: 'record', context });
    });
    await vi.waitFor(async () => expect(await fake.client.isOpen()).toBe(true));
    expect(embed.isOpen).toBe(true);

    await act(() => setPulseAccount(null));
    const order = methods(fake);
    const close = order.lastIndexOf('close');
    expect(fake.calls[close].args).toEqual({ reason: 'host' });
    expect(order.lastIndexOf('setAccount')).toBeGreaterThan(close);
    expect(await result).toMatchObject({ status: 'closed', reason: 'host' });
  });

  it('holds a navigation while Pulse is open and applies it when the flow ends', async () => {
    const fake = fakePulse({ flows: [{ result: 'kept', afterMs: 60_000 }] });
    const go = vi.fn();
    let queued: (path: string) => void = () => {};
    function Nav() {
      queued = useQueuedNavigate(go);
      return null;
    }
    void setPulseAccount('u1');
    render(
      <PulseEmbedProvider
        enabled
        client={fake.client}
        services={noServices}
        loadTypes={() => Promise.resolve(typesList())}
      >
        <Probe />
        <Nav />
      </PulseEmbedProvider>,
    );
    await vi.waitFor(() => expect(status()).toBe('ready'));

    let result: Promise<FlowResult | null> = Promise.resolve(null);
    act(() => {
      result = embed.open({ entry: 'record', context });
    });
    act(() => queued('/app/huddle?postId=p1'));
    expect(go).not.toHaveBeenCalled();

    await act(() => fake.client.close());
    await act(async () => {
      await result;
    });
    expect(go).toHaveBeenCalledExactlyOnceWith('/app/huddle?postId=p1');
    // The result came back twice (the open promise and the flowResult event): handled once.
    await settle();
    expect(count(fake, 'acknowledge')).toBe(1);

    act(() => queued('/app/notifications'));
    expect(go).toHaveBeenLastCalledWith('/app/notifications');
  });

  it('never touches Pulse outside the native app', async () => {
    const fake = fakePulse();
    void setPulseAccount('u1');
    render(
      <PulseEmbedProvider enabled={false} client={fake.client} loadTypes={vi.fn()}>
        <Probe drafts />
      </PulseEmbedProvider>,
    );
    await settle();
    expect(fake.calls).toEqual([]);
    expect(status()).toBe('off');
    expect(embed.surfacesVisible).toBe(false);
  });

  it('stays hidden without the plugin', async () => {
    const fake = fakePulse({ info: { supported: false, unsupportedReason: 'os' } });
    void setPulseAccount('u1');
    mount(fake.client, { drafts: true });
    await vi.waitFor(() => expect(status()).toBe('unavailable'));
    expect(methods(fake)).not.toContain('configure');
    expect(embed.surfacesVisible).toBe(false);
  });

  it.each([
    { capabilities: ['upload.file', 'headless'] },
    { capabilities: ['upload.pulse'] },
    { methods: ['info', 'configure', 'open'] },
    { platform: 'android' as const },
  ])('keeps the link on a shell that cannot host TimeHuddle uploads (%j)', async (info) => {
    const fake = fakePulse({ info });
    void setPulseAccount('u1');
    const { loadTypes } = mount(fake.client);
    await vi.waitFor(() => expect(status()).toBe('unavailable'));
    expect(methods(fake)).not.toContain('configure');
    expect(loadTypes).not.toHaveBeenCalled();
    expect(embed.surfacesVisible).toBe(false);
  });

  it('shows the surfaces while videos are unsent even with the setting off (AD25)', async () => {
    const fake = fakePulse({ flows: [{ result: 'kept' }] });
    void setPulseAccount('u1');
    mount(fake.client, {
      loadTypes: () => Promise.resolve(typesList({ teams: { t1: off } })),
    });
    await vi.waitFor(() => expect(embed.usage).not.toBeNull());
    expect(embed.surfacesVisible).toBe(false);

    // A take kept as a draft: one unsent video on this phone.
    await act(async () => {
      await embed.open({ entry: 'record', context });
    });
    await vi.waitFor(() => expect(embed.usage?.unsent).toBe(1));
    expect(embed.surfacesVisible).toBe(true);
  });
});

describe('pulseConfigureOptions / cssColorToHex', () => {
  it('passes the theme it is given', () => {
    expect(pulseConfigureOptions({ accent: '#27aae1' }).theme).toEqual({ accent: '#27aae1' });
  });

  it('reads computed colours as #rrggbb', () => {
    expect(cssColorToHex('rgb(39, 170, 225)')).toBe('#27aae1');
    expect(cssColorToHex('rgba(39, 170, 225, 1)')).toBe('#27aae1');
    expect(cssColorToHex('#ABC')).toBe('#aabbcc');
    expect(cssColorToHex('rgba(0, 0, 0, 0)')).toBeUndefined();
    expect(cssColorToHex('oklch(0.7 0.1 200)')).toBeUndefined();
  });
});

function draftSeed(id: string) {
  return {
    id,
    draftKey: `inst:${id}`,
    name: `Video ${id}`,
    context,
    state: 'draft' as const,
    clipCount: 1,
    durationMs: 1000,
    hasCaptions: false,
    poster: null,
    createdVia: 'host' as const,
    createdAt: 1,
    updatedAt: 1,
  };
}
