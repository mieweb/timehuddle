/**
 * TicketButton — the composer's Ticket button (#917). It types `#` at the
 * caret, which opens the editor's own ticket list (the `#` trigger in
 * referenceTriggers), so the button and typing `#` are one ticket picker: the
 * button is there for whoever doesn't know about `#`.
 */
import { useRef } from 'react';
import { ComposerChipButton } from './ComposerChipButton';

/** User-facing text, kept in one place for translation. */
export const TICKET_BUTTON_TEXT = {
  label: 'Ticket',
};

/**
 * Whether the caret in the focused field or editor follows something other
 * than whitespace — a word, or a chip — where `#` alone wouldn't open the
 * list (a trigger counts only at the start or after whitespace).
 */
function caretFollowsText(): boolean {
  const active = document.activeElement;
  if (active instanceof HTMLTextAreaElement) {
    const before = active.value[(active.selectionStart ?? active.value.length) - 1];
    return before !== undefined && !/\s/.test(before);
  }
  const selection = document.getSelection();
  const node = selection?.anchorNode;
  if (!selection || !node) return false;
  if (node.nodeType === Node.TEXT_NODE) {
    const before = node.textContent?.[selection.anchorOffset - 1];
    return before !== undefined && !/\s/.test(before);
  }
  // Between elements: after a chip it needs a space; after a line break it doesn't.
  const previous = node.childNodes[selection.anchorOffset - 1];
  return !!previous && previous.nodeName !== 'BR';
}

/**
 * Types `char` at the caret of the focused editor as typing would, so the
 * editor (a textarea or Kerebron) sees ordinary input and opens its list.
 * `execCommand` is the one way to type into an editor neither component
 * exposes an insert for; it keeps the editor's undo history too.
 */
export function typeAtCaret(char: string): void {
  document.execCommand('insertText', false, caretFollowsText() ? ` ${char}` : char);
}

/** Focuses the SuperChat message box the button sits in (its textarea). */
export function focusChatComposer(button: HTMLElement): void {
  button
    .closest('[data-slot="chat-composer"]')
    ?.querySelector<HTMLTextAreaElement>('[data-slot="chat-composer-input"]')
    ?.focus();
}

interface TicketButtonProps {
  /** Puts focus (and the caret where the writer left it) in the editor. */
  focusEditor: (button: HTMLButtonElement) => void;
  disabled?: boolean;
}

export function TicketButton({ focusEditor, disabled }: TicketButtonProps) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  return (
    <ComposerChipButton
      ref={buttonRef}
      onClick={() => {
        if (!buttonRef.current) return;
        focusEditor(buttonRef.current);
        typeAtCaret('#');
      }}
      disabled={disabled}
      leftIcon={
        <svg
          className="w-3.5 h-3.5"
          fill="none"
          viewBox="0 0 24 24"
          stroke="currentColor"
          aria-hidden="true"
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={2}
            d="M15 5v2m0 4v2m0 4v2M5 5a2 2 0 00-2 2v3a2 2 0 110 4v3a2 2 0 002 2h14a2 2 0 002-2v-3a2 2 0 110-4V7a2 2 0 00-2-2H5z"
          />
        </svg>
      }
    >
      {TICKET_BUTTON_TEXT.label}
    </ComposerChipButton>
  );
}
