/** Owner suggestions: CODEOWNERS, recent git authors and a static map, chained first-answer-wins. */
export { CODEOWNERS_LOCATIONS, ownersFor, parseCodeowners, patternToRegex, type CodeownersRule, type ParsedCodeowners } from './codeowners';
export {
  buildOwnerChain,
  createCodeownersResolver,
  createGitBlameResolver,
  createStaticResolver,
  loadStaticOwnerMap,
  OWNER_RESOLVER_IDS,
  ownerChain,
  resolveOwner,
  safeRepoPath,
  staticOwnerMapSchema,
  type OwnerChainConfig,
  type OwnerResolution,
  type OwnerResolverId,
  type StaticOwnerMap,
} from './resolvers';
