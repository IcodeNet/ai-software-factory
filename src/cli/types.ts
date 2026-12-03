/** 0 ok, 1 problems found, 2 bad usage. */
export type ExitCode = 0 | 1 | 2;

export interface CliContext {
  cwd: string;
  env: NodeJS.ProcessEnv;
  envFile: string;
}

export interface Problem {
  key?: string;
  message: string;
  fix: string;
}

export interface CommandResult<T> {
  command: string;
  exitCode: ExitCode;
  data: T;
  problems: Problem[];
  /** Worth knowing but not a failure, such as a local value winning over factory.json. */
  notes?: Problem[];
}

/** Thrown for input the command cannot act on; the runner turns it into exit code 2. */
export class UsageError extends Error {
  constructor(
    message: string,
    readonly fix: string,
  ) {
    super(message);
    this.name = 'UsageError';
  }
}

export const CLI = 'npm run factory --';
