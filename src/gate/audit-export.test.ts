import { describe, expect, it } from 'vitest';
import type { AuditEntry } from '../ports/gate';
import { formatAudit } from './audit-export';

const ENTRY: AuditEntry = { who: 'river.lead', when: '2026-10-22T09:00:00.000Z', gateId: 'g-1', itemId: 'proposal', beforeHash: 'aa', afterHash: 'bb', decision: 'edit', reason: 'clearer, "shorter" title' };

describe('formatAudit', () => {
  it('should write a header and quote cells when the format is csv', () => {
    expect(formatAudit([ENTRY], 'csv')).toBe('who,when,gateId,itemId,decision,beforeHash,afterHash,reason\r\nriver.lead,2026-10-22T09:00:00.000Z,g-1,proposal,edit,aa,bb,"clearer, ""shorter"" title"\r\n');
  });

  it('should prefix a quote when a cell starts like a spreadsheet formula', () => {
    expect(formatAudit([{ ...ENTRY, reason: '=SUM(A1)' }], 'csv')).toContain(",'=SUM(A1)\r\n");
  });

  it('should write the entries as an array when the format is json', () => {
    expect(JSON.parse(formatAudit([ENTRY], 'json'))).toEqual([ENTRY]);
  });
});
