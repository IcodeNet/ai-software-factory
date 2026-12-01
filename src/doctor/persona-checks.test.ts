import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkPersonas, realPersonaCheckDeps } from './persona-checks';

const SHIPPED = path.resolve(__dirname, '..', '..', 'personas');
const FIXTURES = path.resolve(__dirname, '..', 'personas', '__fixtures__');

describe('checkPersonas', () => {
  it('should pass as optional when PERSONAS_DIR is unset', () => {
    expect(checkPersonas({}, realPersonaCheckDeps)).toEqual([{ name: 'personas', ok: true, required: false, detail: 'PERSONAS_DIR unset; personas not enforced' }]);
  });

  it('should report the count when the shipped personas load', () => {
    expect(checkPersonas({ PERSONAS_DIR: SHIPPED }, realPersonaCheckDeps)).toEqual([{ name: 'personas', ok: true, required: true, detail: `10 loaded from ${SHIPPED}, 0 narrowed by project files` }]);
  });

  it('should count project overrides when a project folder narrows a default', () => {
    expect(checkPersonas({ PERSONAS_DIR: SHIPPED, PERSONAS_PROJECT_DIR: path.join(FIXTURES, 'narrow') }, realPersonaCheckDeps)[0]?.detail).toBe(`10 loaded from ${SHIPPED}, 1 narrowed by project files`);
  });

  it('should fail naming the widening when a project file adds a tool', () => {
    expect(checkPersonas({ PERSONAS_DIR: SHIPPED, PERSONAS_PROJECT_DIR: path.join(FIXTURES, 'wider-tools') }, realPersonaCheckDeps)).toEqual([
      { name: 'personas', ok: false, required: true, detail: `${path.join(FIXTURES, 'wider-tools', 'coder.md')}: widens the default: adds tools read-diff` },
    ]);
  });

  it('should not print the persona prompt when a project file is refused', () => {
    expect(checkPersonas({ PERSONAS_DIR: SHIPPED, PERSONAS_PROJECT_DIR: path.join(FIXTURES, 'wider-tools') }, realPersonaCheckDeps)[0]?.detail).not.toContain('Edit only the service folder');
  });
});
