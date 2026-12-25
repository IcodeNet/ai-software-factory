import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { factoryDefinitionSchema } from '../definition/schema';

/**
 * The Pipeline screen's Copy JSON snippet in every state, as `ui/src/pipeline-model.test.ts` pins it, checked against
 * the real definition schema it is pasted into. A shared fixture links the two, because ui/ and src/ compile apart.
 */
const CASES = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'ui', 'src', '__fixtures__', 'plan-snippets.json'), 'utf8')) as { state: string; snippet: object }[];

describe('the Pipeline screen plan snippet', () => {
  it.each(CASES.map((each) => [each.state, each.snippet]))('should give a block factory.json accepts when the stage is %s', (_state, snippet) => {
    expect(factoryDefinitionSchema.safeParse({ schemaVersion: 1, name: 'acme-widgets', ...(snippet as object) }).success).toBe(true);
  });
});
