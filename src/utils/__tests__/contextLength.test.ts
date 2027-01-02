jest.mock('react-native-device-info', () => ({
  __esModule: true,
  default: { getTotalMemorySync: jest.fn(() => 8_000_000_000) },
}));

import {
  AUTO_CONTEXT_LENGTH,
  chooseAutoContextLength,
  getDefaultContextLength,
  isAutoContextLength,
  MAX_DEFAULT_CONTEXT_LENGTH,
} from '@/utils/contextLength';

describe('contextLength', () => {
  it('treats 0, null and invalid values as Auto', () => {
    expect(AUTO_CONTEXT_LENGTH).toBe(0);
    expect(isAutoContextLength(0)).toBe(true);
    expect(isAutoContextLength(null)).toBe(true);
    expect(isAutoContextLength(undefined)).toBe(true);
    expect(isAutoContextLength(NaN)).toBe(true);
    expect(isAutoContextLength(4096)).toBe(false);
  });

  it('picks the largest candidate that fits the trained window and memory budget', () => {
    const choice = chooseAutoContextLength({
      modelContextLength: 32768,
      totalRamBytes: 8e9,
      // Fits up to 4096 only
      estimateBytes: (n) => (n <= 4096 ? 2e9 : 6e9),
    });
    expect(choice).toBe(4096);
  });

  it('never exceeds the model trained context', () => {
    const choice = chooseAutoContextLength({
      modelContextLength: 3000,
      totalRamBytes: 12e9,
      estimateBytes: () => 1e9,
    });
    expect(choice).toBe(3000);
  });

  it('falls back to a RAM tier when metadata or estimate is unavailable', () => {
    const choice = chooseAutoContextLength({ modelContextLength: null, totalRamBytes: null });
    expect(choice).toBeGreaterThanOrEqual(512);
    expect(choice).toBeLessThanOrEqual(MAX_DEFAULT_CONTEXT_LENGTH);
  });

  it('keeps the legacy RAM-tier fallback for callers without metadata', () => {
    expect(getDefaultContextLength()).toBeGreaterThanOrEqual(1024);
  });
});
