import { beforeEach, describe, expect, it } from 'vitest';
import {
  readVideoPosition,
  readVideoIntent,
  saveVideoIntent,
  saveVideoPosition,
} from './videoPlaybackPosition';

const video = '0b7e7c1e-5a3f-4c1d-9e2a-6f1d2c3b4a59';
describe('video playback history', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
  });

  it('isolates accounts, guests and unresolved identities, and handles a backward seek', () => {
    saveVideoPosition('one', video, 23000);
    saveVideoPosition(null, video, 13000);
    saveVideoPosition('one', video.toUpperCase(), 5250);
    saveVideoPosition(undefined, video, 40000);
    expect(readVideoPosition('one', video)).toBe(5250);
    expect(readVideoPosition('two', video)).toBe(0);
    expect(readVideoPosition(null, video)).toBe(13000);
    expect(readVideoPosition(undefined, video)).toBeUndefined();
    expect(localStorage.length).toBe(1);
    expect(sessionStorage.length).toBe(1);
    saveVideoPosition('one', video, 0);
    expect(readVideoPosition('one', video)).toBe(0);
    expect(readVideoPosition(null, video)).toBe(13000);
  });

  it('loads position-only history and keeps pause at zero isolated by viewer', () => {
    localStorage.setItem('timehuddle:video:user:one', JSON.stringify([[video, 9000]]));
    expect(readVideoPosition('one', video)).toBe(9000);
    expect(readVideoIntent('one', video)).toBeNull();
    saveVideoIntent('one', video, 'pause');
    saveVideoPosition('one', video, 0);
    saveVideoIntent('two', video, 'play');
    saveVideoIntent(undefined, video, 'pause');
    expect(readVideoIntent('one', video.toUpperCase())).toBe('pause');
    expect(readVideoPosition('one', video)).toBe(0);
    expect(readVideoIntent('two', video)).toBe('play');
    expect(readVideoIntent(null, video)).toBeNull();
    expect(readVideoIntent(undefined, video)).toBeUndefined();
    saveVideoIntent('one', video, null);
    expect(localStorage.getItem('timehuddle:video:user:one')).toBeNull();
    expect(readVideoIntent('two', video)).toBe('play');
  });

  it('recovers from malformed storage and bounds the history per viewer', () => {
    saveVideoPosition('one', video, 200);
    localStorage.setItem(localStorage.key(0)!, 'invalid');
    expect(readVideoPosition('one', video)).toBe(0);
    saveVideoPosition('one', video, 500);
    expect(readVideoPosition('one', video)).toBe(500);
    for (let i = 0; i < 100; i++) {
      const id = video.slice(0, -4) + i.toString(16).padStart(4, '0');
      saveVideoPosition('one', id, 1000);
    }
    expect(readVideoPosition('one', video)).toBe(0);
  });
});
