import type * as UntrustedText from '../untrusted-text';

/** For `vi.mock` of `untrusted-text`: the same blocks with a fixed nonce, so prompt text can be compared exactly. */
export function withFixedNonce(actual: typeof UntrustedText): typeof UntrustedText {
  return { ...actual, untrustedBlock: (source, text) => actual.untrustedBlock(source, text, 'n0nce000') };
}
