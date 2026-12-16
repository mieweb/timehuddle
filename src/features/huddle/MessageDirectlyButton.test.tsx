import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const createConversation = vi.fn();
vi.mock('@lib/api', () => ({
  huddleApi: { createConversation: (input: unknown) => createConversation(input) },
}));

const offerUndo = vi.fn();
vi.mock('./useUndoOffer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./useUndoOffer')>()),
  useUndoOffer: () => offerUndo,
}));

import { MessageDirectlyButton } from './ConversationControls';

describe('MessageDirectlyButton', () => {
  beforeEach(() => {
    createConversation.mockReset();
    offerUndo.mockReset();
  });
  afterEach(cleanup);

  it('opens the direct message with that teammate', async () => {
    const direct = { id: 'c1', kind: 'direct', displayLabel: 'Bob', undoWindowMs: 15_000 };
    createConversation.mockResolvedValue(direct);
    const onOpened = vi.fn();
    render(
      <MessageDirectlyButton
        teamId="t1"
        personId="bob"
        personName="Bob"
        onOpened={onOpened}
        onUndone={vi.fn()}
      />,
    );

    await userEvent.click(
      screen.getByRole('button', { name: /Open your direct message with Bob/ }),
    );

    expect(createConversation).toHaveBeenCalledWith({
      teamId: 't1',
      kind: 'direct',
      memberIds: ['bob'],
    });
    await waitFor(() => expect(onOpened).toHaveBeenCalledWith(direct));
    expect(offerUndo).toHaveBeenCalledWith(direct, 'Started a direct message with Bob');
  });

  it('says why when the direct message cannot be made', async () => {
    createConversation.mockImplementation(async () => {
      throw new Error('Everyone in a conversation must be on the team');
    });
    const onOpened = vi.fn();
    render(
      <MessageDirectlyButton
        teamId="t1"
        personId="bob"
        personName="Bob"
        onOpened={onOpened}
        onUndone={vi.fn()}
      />,
    );

    await userEvent.click(
      screen.getByRole('button', { name: /Open your direct message with Bob/ }),
    );

    expect((await screen.findByRole('alert')).textContent).toContain('must be on the team');
    expect(onOpened).not.toHaveBeenCalled();
    expect(offerUndo).not.toHaveBeenCalled();
  });
});
