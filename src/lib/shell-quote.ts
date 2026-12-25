/** Single quotes keep a path with spaces as one argument when a Fix line is pasted. */
export const shellQuote = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`;
