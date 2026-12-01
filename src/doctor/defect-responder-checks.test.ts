import { describe, expect, it } from 'vitest';
import { checkDefectResponderPaths } from './defect-responder-checks';

describe('checkDefectResponderPaths', () => {
  it('should report nothing when neither setting is set', () => {
    expect(checkDefectResponderPaths({}, { pathExists: () => false, loadStaticMap: () => ({}) })).toEqual([]);
  });

  it('should fail when the docs folder does not exist', () => {
    expect(checkDefectResponderPaths({ RETRIEVAL_DOCS_DIR: './missing' }, { pathExists: () => false, loadStaticMap: () => ({}) })).toEqual([{ name: 'retrieval-docs', ok: false, required: true, detail: './missing does not exist' }]);
  });

  it('should fail with the first error line when the static map cannot be read', () => {
    const loadStaticMap = () => {
      throw new Error('Unexpected token\nat line 2');
    };

    expect(checkDefectResponderPaths({ OWNER_STATIC_MAP: 'owners.json' }, { pathExists: () => true, loadStaticMap })).toEqual([{ name: 'owner-static-map', ok: false, required: true, detail: 'owners.json: Unexpected token' }]);
  });
});
