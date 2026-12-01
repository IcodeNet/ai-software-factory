import { describe, expect, it } from 'vitest';
import { assertProjectAllowed, isProjectAllowed, ProjectNotAllowedError } from './projects';

describe('isProjectAllowed', () => {
  it('should allow a project when it is on the list', () => {
    expect(isProjectAllowed('acme-widgets', ['acme-widgets'])).toBe(true);
  });

  it('should allow nothing when the list is empty', () => {
    expect(isProjectAllowed('acme-widgets', [])).toBe(false);
  });

  it('should refuse a path-like name when it is on the list', () => {
    expect(isProjectAllowed('../etc', ['../etc'])).toBe(false);
  });
});

describe('assertProjectAllowed', () => {
  it('should throw without echoing an invalid name when the project is refused', () => {
    expect(() => assertProjectAllowed('../etc', [])).toThrow(new ProjectNotAllowedError('../etc'));
    expect(() => assertProjectAllowed('../etc', [])).toThrow('project (invalid) is not on the risk allow-list');
  });
});
