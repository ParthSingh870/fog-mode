import { describe, expect, it } from 'vitest';
import { PROFILE_MINUTES } from './types';

describe('shared/types domain constants', () => {
  it('defines expected passenger transfer presets in minutes', () => {
    expect(PROFILE_MINUTES).toEqual({
      normal: 15,
      luggage: 25,
      family: 30,
      senior: 35,
      extra_mobility: 45,
    });
  });
});
