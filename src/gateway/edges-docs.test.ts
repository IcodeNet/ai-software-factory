import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { Fts5Retriever, formatCitation } from '../retrieval';

/** The same query wireEdges hands the ticket pipeline, run against a real index on disk. */
describe('doc retrieval for tickets', () => {
  it('should find the doc section that matches a ticket and cite its path and lines', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'edges-docs-'));
    fs.mkdirSync(path.join(root, 'docs'));
    fs.writeFileSync(path.join(root, 'docs', 'money.md'), '# Money\n\nAlways add prices with decimal.js, never with floats.\n');
    fs.writeFileSync(path.join(root, 'docs', 'logging.md'), '# Logging\n\nUse pino.\n');
    const retriever = new Fts5Retriever(path.join(root, 'f.db'));
    retriever.indexDirectory(path.join(root, 'docs'));

    const result = await retriever.query({ text: 'Add a cart total for prices', kinds: ['file', 'runbook', 'adr'], limit: 4 });
    retriever.close();

    expect(result.items.map((hit) => formatCitation(hit))[0]).toMatch(/money\.md:\d+-\d+$/);
  });
});
