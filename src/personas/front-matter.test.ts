import { describe, expect, it } from 'vitest';
import { FrontMatterError, parseFrontMatter } from './front-matter';

describe('parseFrontMatter', () => {
  it('should read scalars, inline lists, block lists and one nested map when the header uses them all', () => {
    const source = '---\nid: a\ntools: [x, "y"]\nlist:\n  - one\n  - two\npolicy:\n  allow:\n    - "src/**"\n  deny: []\n---\nBody text.\n';

    expect(parseFrontMatter(source)).toEqual({ data: { id: 'a', tools: ['x', 'y'], list: ['one', 'two'], policy: { allow: ['src/**'], deny: [] } }, body: 'Body text.' });
  });

  it('should accept Windows line endings when the file has them', () => {
    expect(parseFrontMatter('---\r\nid: a\r\n---\r\nBody\r\n')).toEqual({ data: { id: 'a' }, body: 'Body' });
  });

  it('should throw when the file does not open with a fence', () => {
    expect(() => parseFrontMatter('id: a\n')).toThrow(FrontMatterError);
  });

  it('should throw when the closing fence is missing', () => {
    expect(() => parseFrontMatter('---\nid: a\n')).toThrow('closing --- not found');
  });

  it('should throw when a key appears twice', () => {
    expect(() => parseFrontMatter('---\nid: a\nid: b\n---\n')).toThrow('duplicate key id');
  });

  it('should throw when an inline list is not closed', () => {
    expect(() => parseFrontMatter('---\ntools: [a, b\n---\n')).toThrow('unclosed list');
  });
});
