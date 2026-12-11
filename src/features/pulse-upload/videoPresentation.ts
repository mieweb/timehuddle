import { Capacitor } from '@capacitor/core';

/**
 * WebKit prepares an element-fullscreen video's native PiP controller while
 * the app is active. Include the document so the Huddle composer, menus and
 * dialogs portaled to the body stay available around the same playing video.
 */
export const videoPresentation =
  Capacitor.getPlatform() === 'ios'
    ? { getPlaybackFullscreenTarget: () => document.documentElement, preferNativeFullscreen: true }
    : {};
