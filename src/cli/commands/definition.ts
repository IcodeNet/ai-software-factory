import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { FACTORY_CHECKOUT_PATH } from '../../config/env';
import { loadDefinition } from '../../definition/load';
import { factoryDefinitionSchema } from '../../definition/schema';
import type { CliContext, CommandResult } from '../types';

export const DEFAULT_DEFINITION_FILE = 'factory.json';
const EXAMPLE_FILE = path.join(FACTORY_CHECKOUT_PATH, 'examples', 'factory', 'factory.example.json');

export interface DefinitionValidateData {
  file: string;
  valid: boolean;
  name?: string;
}

/** Single quotes keep a path with spaces or shell characters as one argument when the Fix line is pasted. */
function quote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/** Checks the file against the schema only; `config check` also checks the one FACTORY_DEFINITION names. */
export function definitionValidate(context: CliContext, options: { file?: string | undefined }): CommandResult<DefinitionValidateData> {
  const file = path.resolve(context.cwd, options.file ?? DEFAULT_DEFINITION_FILE);
  const result = loadDefinition(file);
  if (result.ok) return { command: 'definition validate', exitCode: 0, data: { file, valid: true, name: result.definition.name }, problems: [] };
  const missing = !fs.existsSync(file);
  const fix = missing ? `cp ${quote(EXAMPLE_FILE)} ${quote(file)}` : `edit ${file}, then npm run factory -- definition validate --file ${quote(file)}`;
  return { command: 'definition validate', exitCode: 1, data: { file, valid: false }, problems: result.problems.map((message) => ({ message: `${file}: ${message}`, fix })) };
}

export function definitionSchema(): CommandResult<{ schema: Record<string, unknown> }> {
  return { command: 'definition schema', exitCode: 0, data: { schema: z.toJSONSchema(factoryDefinitionSchema) }, problems: [] };
}
