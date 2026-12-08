import { Keyboard } from '@capacitor/keyboard';

const editableRegion =
  '[contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"]';
const formFields = [
  'input:not([type="hidden"], [type="file"], [type="button"], [type="submit"], [type="reset"], :disabled)',
  'textarea:not(:disabled)',
  'select:not(:disabled)',
  editableRegion,
].join(', ');

// A host may embed the shared composer inside a larger form. Keep iOS field
// navigation whenever that form has another field to move to.
function isStandaloneChatInput(field: Element | null) {
  if (!field?.closest('[data-mieweb-chat-input]')) return false;
  if (!field.matches('textarea[data-mieweb-chat-input]') && !field.matches(editableRegion)) {
    return false;
  }
  const form = field.closest('form');
  if (!form) return true;
  const keyboardFields = form.querySelectorAll(formFields);
  return Array.from(keyboardFields).every((other) => other === field || field.contains(other));
}

/** The plugin hides the system field toolbar at startup. Keep it for every field
 * except the message editor in a shared chat composer. */
export function installIOSKeyboardAccessory() {
  let lastVisible: boolean | undefined;
  function setVisible(isVisible: boolean) {
    if (lastVisible === isVisible) return;
    lastVisible = isVisible;
    void Keyboard.setAccessoryBarVisible({ isVisible }).catch((error: unknown) => {
      if (lastVisible === isVisible) lastVisible = undefined;
      console.warn('[TimeHuddle] Could not update the keyboard accessory bar', error);
    });
  }

  function syncFocus() {
    setVisible(!isStandaloneChatInput(document.activeElement));
  }
  function prepareForTouch(event: PointerEvent) {
    // UIKit can request the accessory before WebKit reports focus. Prepare it
    // on contact; focusin also covers keyboard and programmatic focus changes.
    const field =
      event.target instanceof Element &&
      event.target.closest('input, textarea, select, [contenteditable]');
    if (field) setVisible(!isStandaloneChatInput(field));
  }
  function focusOut(event: FocusEvent) {
    setVisible(
      !isStandaloneChatInput(event.relatedTarget instanceof Element ? event.relatedTarget : null),
    );
  }
  const restore = () => setVisible(true);
  syncFocus();
  document.addEventListener('pointerdown', prepareForTouch, true);
  document.addEventListener('pointercancel', syncFocus, true);
  document.addEventListener('focusin', syncFocus, true);
  document.addEventListener('focusout', focusOut, true);
  window.addEventListener('keyboardWillShow', syncFocus);
  window.addEventListener('keyboardDidHide', restore);
  window.addEventListener('pagehide', restore);
  return () => {
    document.removeEventListener('pointerdown', prepareForTouch, true);
    document.removeEventListener('pointercancel', syncFocus, true);
    document.removeEventListener('focusin', syncFocus, true);
    document.removeEventListener('focusout', focusOut, true);
    window.removeEventListener('keyboardWillShow', syncFocus);
    window.removeEventListener('keyboardDidHide', restore);
    window.removeEventListener('pagehide', restore);
    restore();
  };
}
