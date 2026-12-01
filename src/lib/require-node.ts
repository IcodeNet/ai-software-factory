/** The oldest Node the factory runs on; the native SQLite module crashes without a message on anything older. */
export const MINIMUM_NODE = { major: 22, minor: 12 } as const;

/** Returns the sentence to show when this Node is too old, or undefined when it is fine. Pure, so tests need no old Node. */
export function nodeVersionProblem(version: string): string | undefined {
  const match = /^v?(\d+)\.(\d+)/.exec(version);
  if (match === null) return `could not read the Node version "${version}"; the factory needs Node ${MINIMUM_NODE.major}.${MINIMUM_NODE.minor} or newer`;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const oldEnough = major < MINIMUM_NODE.major || (major === MINIMUM_NODE.major && minor < MINIMUM_NODE.minor);
  if (!oldEnough) return undefined;
  return `the factory needs Node ${MINIMUM_NODE.major}.${MINIMUM_NODE.minor} or newer, but this is Node ${version.replace(/^v/, '')}. Install Node ${MINIMUM_NODE.major} (nvm install ${MINIMUM_NODE.major}) or put it first on your PATH, then run the command again.`;
}

/** Stops the process with one plain line instead of a silent crash. Entry points import `node-guard`, which calls it. */
export function requireSupportedNode(version: string = process.version): void {
  const problem = nodeVersionProblem(version);
  if (problem === undefined) return;
  process.stderr.write(`${problem}\n`);
  process.exit(1);
}
