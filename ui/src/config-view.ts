export interface ConfigRow {
  key: string;
  description: string;
  secret: boolean;
}

export interface ConfigGroup<Row extends ConfigRow> {
  name: string;
  settings: Row[];
}

export interface SectionCount {
  name: string;
  count: number;
}

export interface SearchHit<Row extends ConfigRow> {
  section: string;
  row: Row;
}

/** One entry per section with how many settings it holds, in the order the server sent them. */
export function sectionCounts<Row extends ConfigRow>(groups: ConfigGroup<Row>[]): SectionCount[] {
  return groups.map((group) => ({ name: group.name, count: group.settings.length }));
}

/** Matches the typed words against the setting name and its description, ignoring case. Every word must match. */
export function searchSettings<Row extends ConfigRow>(groups: ConfigGroup<Row>[], query: string): SearchHit<Row>[] {
  const words = query.toLowerCase().split(/\s+/).filter((word) => word !== '');
  if (words.length === 0) return [];
  const hits: SearchHit<Row>[] = [];
  for (const group of groups) {
    for (const row of group.settings) {
      const haystack = `${row.key} ${row.description}`.toLowerCase();
      if (words.every((word) => haystack.includes(word))) hits.push({ section: group.name, row });
    }
  }
  return hits;
}
