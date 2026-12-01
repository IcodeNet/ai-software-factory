import { describe, expect, it } from 'vitest';
import { contrastRatio, hexToRgb, mix } from './contrast';

describe('contrastRatio', () => {
  it('should be 21 for black on white', () => {
    expect(contrastRatio(hexToRgb('#000000'), hexToRgb('#ffffff'))).toBeCloseTo(21, 5);
  });

  it('should be 1 for the same colour twice', () => {
    expect(contrastRatio(hexToRgb('#4fd1b5'), hexToRgb('#4fd1b5'))).toBeCloseTo(1, 5);
  });

  it('should not depend on which colour is passed first', () => {
    expect(contrastRatio(hexToRgb('#123456'), hexToRgb('#fedcba'))).toBeCloseTo(contrastRatio(hexToRgb('#fedcba'), hexToRgb('#123456')), 10);
  });
});

describe('mix', () => {
  it('should give the halfway colour for 50 percent', () => {
    expect(mix([200, 100, 0], [0, 0, 100], 50)).toEqual([100, 50, 50]);
  });
});
