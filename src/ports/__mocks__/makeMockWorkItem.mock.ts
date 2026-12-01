import type { WorkItem } from '../work-item';

export function makeMockWorkItem(overrides: Partial<WorkItem> = {}): WorkItem {
  return {
    id: 'PROJ-1',
    title: 'Add greet helper',
    description: 'Implement a greet() function in src/greet.ts',
    acceptanceCriteria: 'greet("Ada") returns "Hello, Ada"',
    ...overrides,
  };
}
