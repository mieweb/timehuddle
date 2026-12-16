import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => {
  class ApiError extends Error {
    constructor(
      message: string,
      public readonly status: number,
      public readonly code?: string,
    ) {
      super(message);
    }
  }
  return { ApiError, undoStart: vi.fn() };
});
vi.mock('@lib/api', () => ({ ApiError: api.ApiError, huddleApi: { undoStart: api.undoStart } }));

const toast = vi.hoisted(() => ({ dismiss: vi.fn(), error: vi.fn(), toast: vi.fn() }));
vi.mock('@mieweb/ui', () => ({ useToast: () => toast }));

const { useUndoOffer, UNDO_TEXT } = await import('./useUndoOffer');

const started = { id: 'c1', kind: 'group', undoWindowMs: 15_000 } as never;
const onUndone = vi.fn();

/** The Undo the toast offered, pressed. */
async function pressUndo() {
  const { action } = toast.toast.mock.calls[0][0];
  await act(async () => {
    action.onClick();
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  toast.toast.mockReturnValue('offer1');
  api.undoStart.mockResolvedValue({ id: 'c1', undone: true });
});
afterEach(cleanup);

describe('useUndoOffer', () => {
  it('offers Undo for as long as the server allows it', () => {
    const { result } = renderHook(() => useUndoOffer(onUndone));
    result.current(started, 'Created “Design”');
    expect(toast.toast).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Created “Design”',
        duration: 15_000,
        action: expect.objectContaining({ label: UNDO_TEXT.undo }),
      }),
    );
  });

  it('offers nothing for a start the server says cannot be undone', () => {
    const { result } = renderHook(() => useUndoOffer(onUndone));
    result.current({ id: 'c2', kind: 'direct' } as never, 'Started a direct message with Bob');
    expect(toast.toast).not.toHaveBeenCalled();
  });

  it('undoes the start, says so, and tells the page', async () => {
    const { result } = renderHook(() => useUndoOffer(onUndone));
    result.current(started, 'Created “Design”');
    await pressUndo();
    expect(toast.dismiss).toHaveBeenCalledWith('offer1');
    expect(api.undoStart).toHaveBeenCalledWith('c1');
    expect(toast.toast).toHaveBeenLastCalledWith({ message: UNDO_TEXT.undone });
    expect(onUndone).toHaveBeenCalledWith(started);
  });

  it("shows the server's reason when it refuses, and leaves the page alone", async () => {
    api.undoStart.mockRejectedValue(
      new api.ApiError("Can't undo: someone has already posted, so this start stands.", 400),
    );
    const { result } = renderHook(() => useUndoOffer(onUndone));
    result.current(started, 'Created “Design”');
    await pressUndo();
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('already posted'));
    expect(onUndone).not.toHaveBeenCalled();
  });

  it('calls the latest page handler, not the one from when it was offered', async () => {
    const first = vi.fn();
    const second = vi.fn();
    const { result, rerender } = renderHook(({ handler }) => useUndoOffer(handler), {
      initialProps: { handler: first },
    });
    result.current(started, 'Created “Design”');
    rerender({ handler: second });
    await pressUndo();
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledWith(started);
  });
});
