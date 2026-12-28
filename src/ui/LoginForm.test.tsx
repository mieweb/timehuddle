import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const ddpMocks = vi.hoisted(() => ({
  signUpWithPassword: vi.fn(),
  loginWithPassword: vi.fn(),
  getTeamInvitation: vi.fn(),
  acceptTeamInvitation: vi.fn(),
  devQuickLogin: vi.fn(),
}));

const nativeMocks = vi.hoisted(() => ({
  isNative: false,
  scheme: 'timehuddle',
  ready: Promise.resolve(),
  openBrowser: vi.fn(),
}));

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => nativeMocks.isNative },
}));

vi.mock('@capacitor/browser', () => ({
  Browser: {
    open: nativeMocks.openBrowser,
    addListener: () => Promise.resolve({ remove: vi.fn() }),
  },
}));

vi.mock('../lib/nativeAppScheme', () => ({
  nativeAppScheme: () => nativeMocks.scheme,
  get nativeAppSchemeReady() {
    return nativeMocks.ready;
  },
  canUseSharedOAuth: () =>
    !nativeMocks.isNative || ['timehuddle', 'timehuddledev'].includes(nativeMocks.scheme),
}));

vi.mock('../lib/useSession', () => ({
  useSession: () => ({
    user: null,
    loading: false,
    needsUsernameClaim: false,
    refetch: vi.fn(),
    signOut: vi.fn(),
  }),
}));

vi.mock('../lib/ddp', () => ({
  getDdpClient: () => ddpMocks,
}));

vi.mock('../lib/api', () => ({
  METEOR_BASE_URL: 'http://localhost:3100',
  authApi: {
    signInWithSocial: vi.fn(),
  },
}));

vi.mock('@fortawesome/react-fontawesome', () => ({
  FontAwesomeIcon: () => null,
}));

vi.mock('@mieweb/ui', () => ({
  Button: ({
    children,
    isLoading: _isLoading,
    loadingText: _loadingText,
    fullWidth: _fullWidth,
    ...rest
  }: {
    children: ReactNode;
    [key: string]: unknown;
  }) => <button {...rest}>{children}</button>,
  ButtonGroup: ({ children, ...rest }: React.HTMLAttributes<HTMLDivElement>) => (
    <div {...rest}>{children}</div>
  ),
  Input: ({ label, ...rest }: { label?: string; [key: string]: unknown }) => (
    <label>
      {label}
      <input {...rest} />
    </label>
  ),
  Select: ({ label }: { label?: string }) => <label>{label}</label>,
  Text: ({ children, ...rest }: { children: ReactNode; [key: string]: unknown }) => (
    <span {...rest}>{children}</span>
  ),
}));

import { LoginForm } from './LoginForm';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  nativeMocks.isNative = false;
  nativeMocks.scheme = 'timehuddle';
  nativeMocks.ready = Promise.resolve();
  window.history.replaceState(null, '', '/');
});

describe('LoginForm native OAuth identity', () => {
  it('keeps OAuth on the released native app', async () => {
    nativeMocks.isNative = true;
    vi.stubEnv('VITE_SOCIAL_PROVIDERS', 'google');

    render(<LoginForm />);
    fireEvent.click(await screen.findByRole('button', { name: 'Continue with Google' }));

    await waitFor(() => {
      expect(nativeMocks.openBrowser).toHaveBeenCalledWith({
        url: 'http://localhost:3100/auth/google?native=1&scheme=timehuddle',
        presentationStyle: 'fullscreen',
      });
    });
  });

  it('returns OAuth to the TimeHuddle Dev app that started it', async () => {
    nativeMocks.isNative = true;
    nativeMocks.scheme = 'timehuddledev';
    vi.stubEnv('VITE_SOCIAL_PROVIDERS', 'google');

    render(<LoginForm />);
    fireEvent.click(await screen.findByRole('button', { name: 'Continue with Google' }));

    await waitFor(() => {
      expect(nativeMocks.openBrowser).toHaveBeenCalledWith({
        url: 'http://localhost:3100/auth/google?native=1&scheme=timehuddledev',
        presentationStyle: 'fullscreen',
      });
    });
  });

  it('offers native OAuth only once the app knows which app it is', async () => {
    nativeMocks.isNative = true;
    let identify!: () => void;
    nativeMocks.ready = new Promise((resolve) => (identify = resolve));
    vi.stubEnv('VITE_SOCIAL_PROVIDERS', 'google');

    render(<LoginForm />);

    expect(screen.queryByRole('button', { name: 'Continue with Google' })).toBeNull();
    identify();
    expect(await screen.findByRole('button', { name: 'Continue with Google' })).toBeTruthy();
  });

  it('uses direct sign-in instead of OAuth in an isolated native app', async () => {
    nativeMocks.isNative = true;
    nativeMocks.scheme = 'timehuddle-local-test';
    vi.stubEnv('VITE_SOCIAL_PROVIDERS', 'github,google,apple');
    vi.stubEnv('VITE_DEV_QUICK_LOGIN', 'true');
    ddpMocks.devQuickLogin.mockResolvedValue(undefined);

    render(<LoginForm />);

    expect(screen.queryByRole('button', { name: /^Continue with / })).toBeNull();
    expect(screen.getByLabelText('Password')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Member' }));
    await waitFor(() => expect(ddpMocks.devQuickLogin).toHaveBeenCalledWith('member'));
    expect(nativeMocks.openBrowser).not.toHaveBeenCalled();
  });

  it('keeps web OAuth available when the local native scheme is configured', () => {
    nativeMocks.scheme = 'timehuddle-local-test';
    vi.stubEnv('VITE_SOCIAL_PROVIDERS', 'google');

    render(<LoginForm />);

    expect(screen.getByRole('button', { name: 'Continue with Google' })).toBeTruthy();
  });
});

describe('LoginForm team invitations', () => {
  it('shows the invited team and accepts after account creation', async () => {
    const token = 'a'.repeat(64);
    window.history.replaceState(null, '', `/app?mode=signup&invite=${token}`);
    ddpMocks.getTeamInvitation.mockResolvedValue({
      teamName: 'Support',
      email: 'invitee@example.com',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    ddpMocks.signUpWithPassword.mockResolvedValue(undefined);
    ddpMocks.acceptTeamInvitation.mockResolvedValue(undefined);

    render(<LoginForm />);

    expect(await screen.findByText(/you were invited to join support/i)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('First name'), { target: { value: 'New' } });
    fireEvent.change(screen.getByLabelText('Last name'), { target: { value: 'Member' } });
    fireEvent.change(screen.getByLabelText('Password'), {
      target: { value: 'Password1!' },
    });
    fireEvent.change(screen.getByLabelText('Confirm password'), {
      target: { value: 'Password1!' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create account' }));

    await waitFor(() => {
      expect(ddpMocks.signUpWithPassword).toHaveBeenCalledWith(
        'invitee@example.com',
        'Password1!',
        'New Member',
      );
      expect(ddpMocks.acceptTeamInvitation).toHaveBeenCalledWith(token);
    });
  });

  it('shows an actionable error for an unavailable invitation', async () => {
    window.history.replaceState(null, '', `/app?mode=signup&invite=${'b'.repeat(64)}`);
    ddpMocks.getTeamInvitation.mockRejectedValue(new Error('This invitation has expired.'));

    render(<LoginForm />);

    expect((await screen.findByRole('alert')).textContent).toMatch(/invitation has expired/i);
  });
});

describe('LoginForm dev sign-in gate', () => {
  const devCard = () => screen.queryByRole('group', { name: /development sign-in by role/i });

  it('does not render the dev card in a production build', () => {
    vi.stubEnv('DEV', false);
    vi.stubEnv('MODE', 'production');

    render(<LoginForm />);

    expect(devCard()).toBeNull();
  });

  // `--mode testflight` is a real build (.github/workflows/testflight.yml) whose
  // backend is production, so it never registers the devQuickLogin handler.
  // Gating on MODE !== 'production' shipped five buttons that always failed.
  it('does not render the dev card in a testflight build', () => {
    vi.stubEnv('DEV', false);
    vi.stubEnv('MODE', 'testflight');

    render(<LoginForm />);

    expect(devCard()).toBeNull();
  });

  it('renders the dev card in a production build when the PR-preview flag is set', () => {
    vi.stubEnv('DEV', false);
    vi.stubEnv('MODE', 'production');
    vi.stubEnv('VITE_DEV_QUICK_LOGIN', 'true');

    render(<LoginForm />);

    expect(devCard()).not.toBeNull();
  });

  it('does not render the dev card when the PR-preview flag is anything but "true"', () => {
    vi.stubEnv('DEV', false);
    vi.stubEnv('MODE', 'production');
    vi.stubEnv('VITE_DEV_QUICK_LOGIN', 'false');

    render(<LoginForm />);

    expect(devCard()).toBeNull();
  });

  it('puts the development roles before the email sign-in field', () => {
    vi.stubEnv('DEV', true);

    render(<LoginForm />);

    const group = screen.getByRole('group', { name: /development sign-in by role/i });
    expect(group.compareDocumentPosition(screen.getByLabelText('Email address'))).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    expect(
      within(group)
        .getAllByRole('button')
        .map((b) => b.textContent),
    ).toEqual(['Member', 'Org Admin', 'Org Owner', 'Enterprise Admin', 'Enterprise Owner']);
  });

  it('signs in as the clicked role', async () => {
    vi.stubEnv('DEV', true);
    ddpMocks.devQuickLogin.mockResolvedValue(undefined);

    render(<LoginForm />);
    fireEvent.click(screen.getByRole('button', { name: 'Org Admin' }));

    await waitFor(() => expect(ddpMocks.devQuickLogin).toHaveBeenCalledWith('org-admin'));
  });
});
