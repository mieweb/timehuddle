import { Keyboard } from '@capacitor/keyboard';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { installIOSKeyboardAccessory } from './iosKeyboardAccessory';

vi.mock('@capacitor/keyboard', () => ({
  Keyboard: { setAccessoryBarVisible: vi.fn(async () => {}) },
}));

describe('iOS chat keyboard accessory', () => {
  let uninstall: () => void;
  const setVisible = vi.mocked(Keyboard.setAccessoryBarVisible);

  beforeEach(() => {
    document.body.innerHTML = `
      <textarea data-mieweb-chat-input></textarea>
      <div data-mieweb-chat-input>
        <div contenteditable="true" tabindex="0"><p>Draft</p></div>
        <input type="text" aria-label="Link title" />
      </div>
      <input type="text" aria-label="First name" />
      <input type="text" aria-label="Last name" />
    `;
    setVisible.mockClear();
    uninstall = installIOSKeyboardAccessory();
  });

  afterEach(() => {
    uninstall();
    document.body.replaceChildren();
  });

  it('initially restores native field navigation, hides it before tapping the editor, and restores it on form focus', () => {
    const editor = document.querySelector('textarea')!;
    const name = document.querySelector<HTMLInputElement>('[aria-label="First name"]')!;
    expect(setVisible).toHaveBeenLastCalledWith({ isVisible: true });

    editor.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(setVisible).toHaveBeenLastCalledWith({ isVisible: false });
    editor.focus();
    name.focus();
    expect(setVisible.mock.calls.flat()).toEqual([
      { isVisible: true },
      { isVisible: false },
      { isVisible: true },
    ]);
  });

  it('supports rich editable focus, leaving other fields in the same UI untouched', () => {
    const rich = document.querySelector<HTMLElement>('[contenteditable]')!;
    rich.querySelector('p')!.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(setVisible).toHaveBeenLastCalledWith({ isVisible: false });
    // A cancelled touch without a focus change must restore the prior policy.
    rich.dispatchEvent(new Event('pointercancel', { bubbles: true }));
    expect(setVisible).toHaveBeenLastCalledWith({ isVisible: true });
    rich.focus();
    expect(setVisible).toHaveBeenLastCalledWith({ isVisible: false });
    document.querySelector<HTMLInputElement>('[aria-label="Link title"]')!.focus();
    expect(setVisible).toHaveBeenLastCalledWith({ isVisible: true });
  });

  it('keeps native field navigation when an app embeds the composer in a multi-field form', () => {
    const form = document.createElement('form');
    const title = document.createElement('input');
    const editor = document.querySelector('textarea')!;
    form.append(title, editor);
    document.body.append(form);
    editor.focus();
    expect(setVisible.mock.calls.flat()).toEqual([{ isVisible: true }]);
    title.remove();
    editor.blur();
    editor.focus();
    expect(setVisible).toHaveBeenLastCalledWith({ isVisible: false });
  });

  it('resets after a focused editor disappears or the page is left, and reapplies on keyboard reopening', () => {
    const editor = document.querySelector('textarea')!;
    editor.focus();
    window.dispatchEvent(new Event('keyboardDidHide'));
    expect(setVisible).toHaveBeenLastCalledWith({ isVisible: true });
    window.dispatchEvent(new Event('keyboardWillShow'));
    expect(setVisible).toHaveBeenLastCalledWith({ isVisible: false });
    editor.remove();
    window.dispatchEvent(new Event('pagehide'));
    expect(setVisible).toHaveBeenLastCalledWith({ isVisible: true });
    uninstall();
    const count = setVisible.mock.calls.length;
    document.querySelector<HTMLElement>('[contenteditable]')!.focus();
    expect(setVisible.mock.calls).toHaveLength(count);
  });
});
