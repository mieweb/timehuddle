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

/** Blocks a line can start in: the caret's text is read from its start. */
const TEXT_BLOCK =
  'p, li, h1, h2, h3, h4, h5, h6, blockquote, pre, td, th, [contenteditable="true"]';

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
  if (!selection?.rangeCount) return false;
  const caret = selection.getRangeAt(0);
  const container = caret.startContainer;
  const element = container instanceof Element ? container : container.parentElement;
  const block = element?.closest(TEXT_BLOCK);
  if (!block) return false;
  // The text from the line's start to the caret, across bold, links and
  // chips: a text node's start is not the line's start.
  const before = document.createRange();
  before.setStart(block, 0);
  before.setEnd(container, caret.startOffset);
  const last = before.toString().slice(-1);
  return last !== '' && !/\s/.test(last);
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

/** Whether focus is in something `typeAtCaret` can type into. */
const editing = (): boolean => {
  const active = document.activeElement;
  return (
    active instanceof HTMLTextAreaElement ||
    (active instanceof HTMLElement && active.closest('[contenteditable="true"]') !== null)
  );
};

/** How long a still-loading editor has to take focus before the click is dropped. */
const FOCUS_WAIT_MS = 3000;

/**
 * Resolves once focus is in an editor — at once, or when one still loading
 * takes it — and false if none does in time.
 */
function whenEditing(): Promise<boolean> {
  if (editing()) return Promise.resolve(true);
  return new Promise((resolve) => {
    const done = (ok: boolean) => {
      document.removeEventListener('focusin', onFocus);
      clearTimeout(timer);
      resolve(ok);
    };
    const onFocus = () => editing() && done(true);
    const timer = setTimeout(() => done(false), FOCUS_WAIT_MS);
    document.addEventListener('focusin', onFocus);
  });
}

/** Focuses the SuperChat message box the button sits in (its textarea). */
export function focusChatComposer(button: HTMLElement): void {
  button
    .closest('[data-slot="chat-composer"]')
    ?.querySelector<HTMLTextAreaElement>('[data-slot="chat-composer-input"]')
    ?.focus();
}

interface TicketButtonProps {
  /**
   * Puts focus (and the caret where the writer left it) in the editor. It may
   * finish later, while the editor loads; the `#` waits for it. Left out while
   * there is no editor yet, which disables the button.
   */
  focusEditor?: (button: HTMLButtonElement) => void;
  disabled?: boolean;
}

export function TicketButton({ focusEditor, disabled }: TicketButtonProps) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  return (
    <ComposerChipButton
      ref={buttonRef}
      onClick={() => {
        if (!buttonRef.current || !focusEditor) return;
        focusEditor(buttonRef.current);
        void whenEditing().then((ready) => ready && typeAtCaret('#'));
      }}
      disabled={disabled || !focusEditor}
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
