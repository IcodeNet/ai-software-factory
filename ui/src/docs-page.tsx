import type { ReactElement } from 'react';
import { useEffect, useMemo, useState } from 'react';
import { apiRequest, type ApiError } from './api';
import { Diagram } from './diagram';
import { Issue } from './fix-popup';
import { parseMarkdown, resolveLink, type Block, type Inline } from './markdown';

interface DocEntry {
  path: string;
  title: string;
  section: string;
}

interface DocHit {
  path: string;
  title: string;
  snippet: string;
}

/** The page the reader opens first. */
const START_PAGE = 'what-this-repo-is.md';

function Inlines({ inlines, from, onOpen }: { inlines: Inline[]; from: string; onOpen: (path: string) => void }): ReactElement {
  return (
    <>
      {inlines.map((inline, index) => {
        if (inline.kind === 'code') return <code key={index}>{inline.text}</code>;
        if (inline.kind === 'bold') return <strong key={index}>{inline.text}</strong>;
        if (inline.kind === 'text') return <span key={index}>{inline.text}</span>;
        const target = resolveLink(inline.href, from);
        if (target.kind === 'doc') {
          return (
            <a key={index} href="#/docs" onClick={(event) => (event.preventDefault(), onOpen(target.path))}>
              {inline.text}
            </a>
          );
        }
        if (target.kind === 'external') {
          return (
            <a key={index} href={target.href} target="_blank" rel="noreferrer noopener">
              {inline.text}
            </a>
          );
        }
        return <span key={index}>{inline.text}</span>;
      })}
    </>
  );
}

function BlockView({ block, from, onOpen }: { block: Block; from: string; onOpen: (path: string) => void }): ReactElement {
  const inl = (inlines: Inline[]): ReactElement => <Inlines inlines={inlines} from={from} onOpen={onOpen} />;
  if (block.kind === 'heading') {
    const Tag = `h${Math.min(block.level + 1, 5)}` as 'h2' | 'h3' | 'h4' | 'h5';
    return <Tag>{inl(block.inlines)}</Tag>;
  }
  if (block.kind === 'paragraph') return <p>{inl(block.inlines)}</p>;
  if (block.kind === 'rule') return <hr />;
  if (block.kind === 'code' && block.language === 'mermaid') return <Diagram source={block.text} />;
  if (block.kind === 'code') return <pre className="doc-code">{block.text}</pre>;
  if (block.kind === 'list') {
    const items = block.items.map((item, index) => <li key={index}>{inl(item)}</li>);
    return block.ordered ? <ol>{items}</ol> : <ul>{items}</ul>;
  }
  return (
    <div className="table-scroll">
      <table>
        <thead>
          <tr>
            {block.header.map((cell, index) => (
              <th key={index} scope="col">
                {inl(cell)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {block.rows.map((row, rowIndex) => (
            <tr key={rowIndex}>
              {row.map((cell, index) => (
                <td key={index}>{inl(cell)}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function DocsPage(): ReactElement {
  const [pages, setPages] = useState<DocEntry[] | undefined>();
  const [problem, setProblem] = useState<ApiError | undefined>();
  const [current, setCurrent] = useState<string | undefined>();
  const [text, setText] = useState<string | undefined>();
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<DocHit[] | undefined>();

  useEffect(() => {
    void apiRequest<{ pages: DocEntry[] }>('GET', '/api/docs').then((result) => {
      if (!result.ok) return setProblem(result.error);
      setPages(result.data.pages);
      setCurrent((open) => open ?? (result.data.pages.some((page) => page.path === START_PAGE) ? START_PAGE : result.data.pages[0]?.path));
    });
  }, []);

  useEffect(() => {
    if (current === undefined) return;
    let cancelled = false;
    setText(undefined);
    void apiRequest<{ text: string }>('GET', `/api/docs/page?path=${encodeURIComponent(current)}`).then((result) => {
      if (!cancelled) setText(result.ok ? result.data.text : `Could not open ${current}: ${result.error.error}`);
    });
    return () => {
      cancelled = true;
    };
  }, [current]);

  useEffect(() => {
    if (query.trim().length < 2) return setHits(undefined);
    let cancelled = false;
    const timer = setTimeout(() => {
      void apiRequest<{ hits: DocHit[] }>('GET', `/api/docs/search?q=${encodeURIComponent(query.trim())}`).then((result) => {
        if (!cancelled && result.ok) setHits(result.data.hits);
      });
    }, 200);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [query]);

  const blocks = useMemo(() => (text === undefined ? [] : parseMarkdown(text)), [text]);
  const sections = useMemo(() => {
    const grouped = new Map<string, DocEntry[]>();
    for (const page of pages ?? []) grouped.set(page.section, [...(grouped.get(page.section) ?? []), page]);
    return [...grouped.entries()];
  }, [pages]);

  const open = (path: string): void => {
    setQuery('');
    setCurrent(path);
  };

  if (problem !== undefined) return <Issue message={problem.error} fix={problem.fix} />;
  if (pages === undefined) return <p role="status">Loading the documentation…</p>;

  return (
    <section aria-labelledby="docs-heading" className="docs">
      <h2 id="docs-heading">Docs</h2>
      <div className="docs-body">
        <nav aria-label="documentation pages" className="docs-nav">
          <label htmlFor="docs-search" className="sr-only">
            Search the documentation
          </label>
          <input id="docs-search" type="search" placeholder="Search the docs" value={query} onChange={(event) => setQuery(event.target.value)} />
          {hits !== undefined ? (
            <ul aria-label="search results">
              {hits.length === 0 && <li>No page has all of those words.</li>}
              {hits.map((hit) => (
                <li key={hit.path}>
                  <button type="button" className="link" onClick={() => open(hit.path)}>
                    {hit.title}
                  </button>
                  <small>{hit.snippet}</small>
                </li>
              ))}
            </ul>
          ) : (
            sections.map(([section, entries]) => (
              <div key={section}>
                <h3>{section === 'docs' ? 'Start here' : section}</h3>
                <ul>
                  {entries.map((page) => (
                    <li key={page.path}>
                      <button type="button" className="link" aria-current={page.path === current ? 'page' : undefined} onClick={() => open(page.path)}>
                        {page.title}
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            ))
          )}
        </nav>
        <article className="docs-article" aria-live="polite">
          {text === undefined ? <p role="status">Loading…</p> : blocks.map((block, index) => <BlockView key={index} block={block} from={current ?? ''} onOpen={open} />)}
        </article>
      </div>
    </section>
  );
}
