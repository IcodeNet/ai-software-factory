import { describe, expect, it } from 'vitest';
import { nodeVersionProblem } from './require-node';

describe('nodeVersionProblem', () => {
  it.each(['v18.19.1', 'v20.11.0', 'v22.11.9', 'v22.0.0'])('should explain what to install when the Node version is %s', (version) => {
    expect(nodeVersionProblem(version)).toContain('the factory needs Node 22.12 or newer');
  });

  it('should name the version it found and the way out when Node is too old', () => {
    expect(nodeVersionProblem('v18.19.1')).toBe('the factory needs Node 22.12 or newer, but this is Node 18.19.1. Install Node 22 (nvm install 22) or put it first on your PATH, then run the command again.');
  });

  it.each(['v22.12.0', 'v22.20.0', 'v24.1.0', 'v26.7.0'])('should accept Node %s', (version) => {
    expect(nodeVersionProblem(version)).toBeUndefined();
  });

  it('should say it could not read the version when the text is not a version', () => {
    expect(nodeVersionProblem('banana')).toBe('could not read the Node version "banana"; the factory needs Node 22.12 or newer');
  });
});
