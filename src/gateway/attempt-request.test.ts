import { describe, expect, it } from 'vitest';
import { attemptsForTicket } from './attempt-request';

describe('attemptsForTicket', () => {
  it('should use the configured number when the ticket says nothing', () => {
    expect(attemptsForTicket(3, 'Add a greet function.')).toBe(3);
  });

  it('should lower the attempts when the ticket asks for fewer', () => {
    expect(attemptsForTicket(3, 'Add a greet function.\nMax attempts: 1')).toBe(1);
  });

  it('should never raise the attempts above the configured number', () => {
    expect(attemptsForTicket(2, 'Max attempts: 3')).toBe(2);
  });

  it('should never raise the attempts above the hard cap of three when the setting is higher', () => {
    expect(attemptsForTicket(9, 'Max attempts: 9')).toBe(3);
  });

  it.each(['Max attempts: 0', 'Max attempts: -1', 'Max attempts: 1.5', 'Max attempts: many', 'Max attempts: 1000'])('should ignore the line "%s" and keep the configured number', (line) => {
    expect(attemptsForTicket(3, line)).toBe(3);
  });

  it('should ignore a sentence that only mentions attempts', () => {
    expect(attemptsForTicket(3, 'Please keep max attempts: 1 in mind when you plan.')).toBe(3);
  });

  it.each(['- Max attempts: 2', '  maximum attempts = 2', 'MAX ATTEMPTS:2'])('should read the line "%s"', (line) => {
    expect(attemptsForTicket(3, line)).toBe(2);
  });

  it('should read the line from the second text when the first has none', () => {
    expect(attemptsForTicket(3, 'no line here', 'Max attempts: 2')).toBe(2);
  });

  it('should keep the configured number when the configured number is below one', () => {
    expect(attemptsForTicket(0, 'Max attempts: 2')).toBe(1);
  });
});
