import { describe, expect, it } from 'vitest';
import { searchSettings, sectionCounts, type ConfigGroup, type ConfigRow } from './config-view';

const row = (key: string, description: string): ConfigRow => ({ key, description, secret: false });
const GROUPS: ConfigGroup<ConfigRow>[] = [
  { name: 'server', settings: [row('PORT', 'HTTP port.'), row('LOG_LEVEL', 'Log level, or silent.')] },
  { name: 'repo', settings: [row('REPO_PATH', 'Folder the factory works in.'), row('MAX_ATTEMPTS', 'Verify attempts before quarantine, 1 to 3.'), row('BASE_BRANCH', 'Branch pull requests start from.')] },
  { name: 'empty', settings: [] },
];

describe('sectionCounts', () => {
  it('should give each section its name and how many settings it holds, in order', () => {
    expect(sectionCounts(GROUPS)).toEqual([
      { name: 'server', count: 2 },
      { name: 'repo', count: 3 },
      { name: 'empty', count: 0 },
    ]);
  });
});

describe('searchSettings', () => {
  it('should find a setting by part of its name, ignoring case', () => {
    expect(searchSettings(GROUPS, 'port').map((hit) => hit.row.key)).toEqual(['PORT']);
  });

  it('should find a setting by a word in its description and say which section it is in', () => {
    expect(searchSettings(GROUPS, 'quarantine')).toEqual([{ section: 'repo', row: GROUPS[1]?.settings[1] }]);
  });

  it('should need every word to match', () => {
    expect(searchSettings(GROUPS, 'verify attempts').map((hit) => hit.row.key)).toEqual(['MAX_ATTEMPTS']);
    expect(searchSettings(GROUPS, 'verify banana')).toEqual([]);
  });

  it.each([[''], ['   ']])('should return nothing for the empty search %j', (query) => {
    expect(searchSettings(GROUPS, query)).toEqual([]);
  });
});
