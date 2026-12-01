import { describe, expect, it } from 'vitest';
import { plainReason } from './plain-reason';

describe('plainReason', () => {
  it.each([
    ['Invalid input: expected number, received NaN', 'must be a number'],
    ['Invalid input: expected int, received number', 'must be a whole number, with no decimals'],
    ['Too small: expected number to be >=1', 'must be 1 or more'],
    ['Too small: expected number to be >0', 'must be more than 0'],
    ['Too big: expected number to be <=3', 'must be 3 or less'],
    ['Invalid URL', 'must be a web address such as http://localhost:8080'],
    ['Invalid input', 'is not an accepted value'],
    ['Invalid option: expected one of "development"|"test"|"production"', 'must be one of: development, test, production'],
  ])('should say %s as: %s', (raw, expected) => {
    expect(plainReason(raw)).toBe(expected);
  });

  it('should return an unknown message unchanged so nothing is hidden', () => {
    expect(plainReason('must look like 256kb or 1mb')).toBe('must look like 256kb or 1mb');
  });
});
