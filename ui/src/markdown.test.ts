import { describe, expect, it } from 'vitest';
import { parseInline, parseMarkdown, resolveLink } from './markdown';

describe('parseInline', () => {
  it('should split code, bold and link out of plain text', () => {
    expect(parseInline('a `b` **c** [d](e.md) f')).toEqual([
      { kind: 'text', text: 'a ' },
      { kind: 'code', text: 'b' },
      { kind: 'text', text: ' ' },
      { kind: 'bold', text: 'c' },
      { kind: 'text', text: ' ' },
      { kind: 'link', text: 'd', href: 'e.md' },
      { kind: 'text', text: ' f' },
    ]);
  });

  it('should keep angle brackets as text, never as markup', () => {
    expect(parseInline('<script>alert(1)</script>')).toEqual([{ kind: 'text', text: '<script>alert(1)</script>' }]);
  });
});

describe('parseMarkdown', () => {
  it('should read a heading, a paragraph and a bullet list', () => {
    const blocks = parseMarkdown('# Title\n\nSome words\nmore words\n\n- one\n- two\n');

    expect(blocks.map((block) => block.kind)).toEqual(['heading', 'paragraph', 'list']);
    expect(blocks[1]).toEqual({ kind: 'paragraph', inlines: [{ kind: 'text', text: 'Some words more words' }] });
  });

  it('should read a numbered list as ordered', () => {
    expect(parseMarkdown('1. a\n2. b')[0]).toMatchObject({ kind: 'list', ordered: true });
  });

  it('should keep a code block as it is, with its language', () => {
    expect(parseMarkdown('```sh\nnpm test\n# not a heading\n```')).toEqual([{ kind: 'code', language: 'sh', text: 'npm test\n# not a heading' }]);
  });

  it('should read a table with a header and rows', () => {
    const [table] = parseMarkdown('| A | B |\n| --- | --- |\n| 1 | `2` |');

    expect(table).toMatchObject({ kind: 'table' });
    expect(table?.kind === 'table' ? table.rows : []).toHaveLength(1);
  });

  it('should not loop on an unclosed code block', () => {
    expect(parseMarkdown('```\nnever closed')).toEqual([{ kind: 'code', language: '', text: 'never closed' }]);
  });

  it('should return no blocks for an empty page', () => {
    expect(parseMarkdown('')).toEqual([]);
  });
});

describe('resolveLink', () => {
  it('should resolve a sibling page against the page it is on', () => {
    expect(resolveLink('overview.md', 'architecture/components.md')).toEqual({ kind: 'doc', path: 'architecture/overview.md' });
  });

  it('should resolve a parent folder link', () => {
    expect(resolveLink('../glossary.md#fix', 'architecture/components.md')).toEqual({ kind: 'doc', path: 'glossary.md' });
  });

  it('should refuse a link that climbs above the docs folder', () => {
    expect(resolveLink('../../etc/x.md', 'architecture/components.md')).toEqual({ kind: 'none' });
  });

  it('should allow an https link to leave the page', () => {
    expect(resolveLink('https://example.com/a', 'faq.md')).toEqual({ kind: 'external', href: 'https://example.com/a' });
  });

  it.each(['javascript:alert(1)', 'data:text/html,x', '//evil.test/x', 'file:///etc/passwd'])('should send %s nowhere', (href) => {
    expect(resolveLink(href, 'faq.md')).toEqual({ kind: 'none' });
  });

  it.each(['javascript:alert(1)//x.md', 'data:text/markdown,x.md', 'file:///etc/x.md', 'vbscript:x.md'])('should send %s nowhere even though it ends in .md', (href) => {
    expect(resolveLink(href, 'faq.md')).toEqual({ kind: 'none' });
  });

  it('should send a link to a source file nowhere because only docs pages open here', () => {
    expect(resolveLink('../src/ui/server.ts', 'architecture/components.md')).toEqual({ kind: 'none' });
  });
});
