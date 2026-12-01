import { build } from 'esbuild';
import { copyFileSync, mkdirSync } from 'node:fs';

const out = 'dist/ui';
mkdirSync(out, { recursive: true });
await build({
  entryPoints: ['ui/src/main.tsx'],
  outfile: `${out}/app.js`,
  bundle: true,
  minify: true,
  format: 'iife',
  jsx: 'automatic',
  target: 'es2022',
  loader: { '.css': 'css' },
  define: { 'process.env.NODE_ENV': '"production"' },
});
await build({
  entryPoints: ['ui/src/mermaid-entry.ts'],
  outfile: `${out}/mermaid.js`,
  bundle: true,
  minify: true,
  format: 'iife',
  target: 'es2022',
  define: { 'process.env.NODE_ENV': '"production"' },
  logLevel: 'error',
});
copyFileSync('ui/static/index.html', `${out}/index.html`);
copyFileSync('ui/static/app.css', `${out}/app.css`);
copyFileSync('node_modules/@xyflow/react/dist/style.css', `${out}/flow.css`);
copyFileSync('ui/static/tokens.css', `${out}/tokens.css`);
copyFileSync('ui/static/theme-init.js', `${out}/theme-init.js`);
copyFileSync('ui/static/logo-mark.png', `${out}/logo-mark.png`);
copyFileSync('ui/static/favicon.png', `${out}/favicon.png`);
console.log(`ui bundle written to ${out}`);
