import { cleanup, fireEvent, render, screen } from '@testing-library/react';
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

describe('TicketButton', () => {
  it('focuses the message box and types # at the caret', () => {
    const textarea = renderComposer('');
    fireEvent.click(screen.getByRole('button', { name: 'Ticket' }));

    expect(document.activeElement).toBe(textarea);
    expect(execCommand).toHaveBeenCalledWith('insertText', false, '#');
  });

  it('puts a space before # when the caret follows a word, so the list opens', () => {
    renderComposer('Working on');
    fireEvent.click(screen.getByRole('button', { name: 'Ticket' }));

    expect(execCommand).toHaveBeenCalledWith('insertText', false, ' #');
  });

  it('types # alone after a space or a new line', () => {
    renderComposer('Working on ');
    fireEvent.click(screen.getByRole('button', { name: 'Ticket' }));
    expect(execCommand).toHaveBeenLastCalledWith('insertText', false, '#');

    cleanup();
    renderComposer('Working on\n');
    fireEvent.click(screen.getByRole('button', { name: 'Ticket' }));
    expect(execCommand).toHaveBeenLastCalledWith('insertText', false, '#');
  });

  it('reads the caret, not the end of the text', () => {
    renderComposer('fix it', 0);
    fireEvent.click(screen.getByRole('button', { name: 'Ticket' }));

    expect(execCommand).toHaveBeenCalledWith('insertText', false, '#');
  });
});
