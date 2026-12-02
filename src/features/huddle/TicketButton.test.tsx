import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { focusChatComposer, TicketButton } from './TicketButton';

/** jsdom has no editing commands; record what the button would type. */
const execCommand = vi.fn(() => true);

beforeEach(() => {
  Object.defineProperty(document, 'execCommand', { value: execCommand, configurable: true });
});
afterEach(() => {
  cleanup();
  execCommand.mockClear();
});

/** A SuperChat-shaped message box: the textarea and the button's slot. */
function renderComposer(draft: string, caret = draft.length) {
  render(
    <div data-slot="chat-composer">
      <textarea data-slot="chat-composer-input" aria-label="Message" defaultValue={draft} />
      <TicketButton focusEditor={focusChatComposer} />
    </div>,
  );
  const textarea = screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement;
  textarea.setSelectionRange(caret, caret);
  return textarea;
}

/** Clicks Ticket and lets its wait for focus settle. */
const clickTicket = () =>
  act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Ticket' }));
  });

describe('TicketButton', () => {
  it('focuses the message box and types # at the caret', async () => {
    const textarea = renderComposer('');
    await clickTicket();

    expect(document.activeElement).toBe(textarea);
    expect(execCommand).toHaveBeenCalledWith('insertText', false, '#');
  });

  it('puts a space before # when the caret follows a word, so the list opens', async () => {
    renderComposer('Working on');
    await clickTicket();

    expect(execCommand).toHaveBeenCalledWith('insertText', false, ' #');
  });

  it('types # alone after a space or a new line', async () => {
    renderComposer('Working on ');
    await clickTicket();
    expect(execCommand).toHaveBeenLastCalledWith('insertText', false, '#');

    cleanup();
    renderComposer('Working on\n');
    await clickTicket();
    expect(execCommand).toHaveBeenLastCalledWith('insertText', false, '#');
  });

  it('reads the caret, not the end of the text', async () => {
    renderComposer('fix it', 0);
    await clickTicket();

    expect(execCommand).toHaveBeenCalledWith('insertText', false, '#');
  });

  it('reads across bold text in a rich editor, not just the text node', async () => {
    // Focusing puts the caret at the start of "next", right after the bold
    // word, as the editor restores it.
    const focusAfterBold = () => {
      screen.getByLabelText('Plan').focus();
      const range = document.createRange();
      range.setStart(screen.getByTestId('next').firstChild!, 0);
      range.collapse(true);
      document.getSelection()!.removeAllRanges();
      document.getSelection()!.addRange(range);
    };
    render(
      <div>
        <div contentEditable suppressContentEditableWarning tabIndex={0} aria-label="Plan">
          <p>
            <strong>work</strong>
            <span data-testid="next">next</span>
          </p>
        </div>
        <TicketButton focusEditor={focusAfterBold} />
      </div>,
    );
    await clickTicket();
    expect(execCommand).toHaveBeenCalledWith('insertText', false, ' #');
  });

  it('is disabled until there is an editor to type into', () => {
    render(<TicketButton />);
    expect((screen.getByRole('button', { name: 'Ticket' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it('waits for an editor still loading to take focus before typing', async () => {
    vi.useFakeTimers();
    const later = document.createElement('textarea');
    document.body.append(later);
    render(<TicketButton focusEditor={() => setTimeout(() => later.focus(), 100)} />);
    fireEvent.click(screen.getByRole('button', { name: 'Ticket' }));
    expect(execCommand).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(execCommand).toHaveBeenCalledWith('insertText', false, '#');
    vi.useRealTimers();
    later.remove();
  });
});
