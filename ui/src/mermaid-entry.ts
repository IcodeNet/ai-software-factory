import mermaid from 'mermaid';

/**
 * Loaded on demand by the Docs screen as its own file, so the 5 MB of the diagram library is only fetched when a
 * page has a diagram. `strict` makes the library clean every label, and plain SVG text avoids HTML inside the picture.
 */
export interface DiagramRenderer {
  render: (id: string, source: string, dark: boolean) => Promise<string>;
}

declare global {
  interface Window {
    factoryDiagrams?: DiagramRenderer;
  }
}

window.factoryDiagrams = {
  async render(id, source, dark) {
    mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme: dark ? 'dark' : 'neutral', htmlLabels: false, flowchart: { htmlLabels: false } });
    const { svg } = await mermaid.render(id, source);
    return svg;
  },
};
