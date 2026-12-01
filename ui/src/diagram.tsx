import type { ReactElement } from 'react';
import { useEffect, useRef, useState } from 'react';

let loading: Promise<void> | undefined;

/** Fetches the diagram library once. A failed load is forgotten so the next diagram can try again. */
function loadLibrary(): Promise<void> {
  if (window.factoryDiagrams !== undefined) return Promise.resolve();
  loading ??= new Promise<void>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'mermaid.js';
    script.onload = () => resolve();
    script.onerror = () => reject(new Error('the diagram library could not be loaded'));
    document.head.append(script);
  }).catch((error: unknown) => {
    loading = undefined;
    throw error;
  });
  return loading;
}

let counter = 0;

function parsedSvg(root: Element): SVGSVGElement | null {
  return root.querySelector('svg');
}

/** Draws the picture at the size its text was laid out for. Shrinking a wide diagram to the column makes the words too small to read, so the figure scrolls sideways instead. */
export function fitToNaturalSize(svg: SVGSVGElement | null): void {
  const box = svg?.viewBox.baseVal;
  if (svg === null || box === undefined || box.width === 0) return;
  svg.style.setProperty('max-width', 'none');
  svg.style.setProperty('width', `${box.width}px`);
  svg.style.setProperty('height', `${box.height}px`);
}

/**
 * The page's content policy forbids inline styles, and the diagram library writes a style block plus style attributes.
 * Both are moved to the browser's style API, which the policy allows, so the policy itself stays strict.
 */
export function applyStyles(root: Element): void {
  for (const block of root.querySelectorAll('style')) {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(block.textContent ?? '');
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    block.remove();
  }
  for (const element of root.querySelectorAll<SVGElement | HTMLElement>('[style]')) {
    const text = element.getAttribute('style') ?? '';
    element.removeAttribute('style');
    for (const declaration of text.split(';')) {
      const colon = declaration.indexOf(':');
      if (colon < 1) continue;
      const important = /!important\s*$/i.test(declaration);
      const value = declaration.slice(colon + 1).replace(/!important\s*$/i, '').trim();
      element.style.setProperty(declaration.slice(0, colon).trim(), value, important ? 'important' : '');
    }
  }
}

/** A diagram drawn from its text. If it cannot be drawn, the text is shown with the reason, so nothing is lost. */
export function Diagram({ source }: { source: string }): ReactElement {
  const holder = useRef<HTMLDivElement>(null);
  const [problem, setProblem] = useState<string | undefined>();
  const [drawn, setDrawn] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setProblem(undefined);
    setDrawn(false);
    const dark = document.documentElement.getAttribute('data-theme') !== 'light';
    counter += 1;
    loadLibrary()
      .then(() => window.factoryDiagrams?.render(`diagram-${counter}`, source, dark))
      .then((svg) => {
        if (cancelled || svg === undefined || holder.current === null) return;
        const parsed = new DOMParser().parseFromString(svg, 'text/html').body.querySelector('svg');
        if (parsed === null) throw new Error('the library returned no picture');
        holder.current.replaceChildren(document.importNode(parsed, true));
        applyStyles(holder.current);
        fitToNaturalSize(parsedSvg(holder.current));
        setDrawn(true);
      })
      .catch((error: unknown) => {
        if (!cancelled) setProblem(error instanceof Error ? error.message : 'the diagram could not be drawn');
      });
    return () => {
      cancelled = true;
    };
  }, [source]);

  return (
    <figure className="diagram">
      <div ref={holder} role="img" aria-label="diagram" className="diagram-svg" />
      {!drawn && problem === undefined && <p role="status">Drawing the diagram…</p>}
      {problem !== undefined && (
        <>
          <p role="alert">This diagram could not be drawn: {problem}. Its text is below.</p>
          <pre className="doc-code">{source}</pre>
        </>
      )}
    </figure>
  );
}
