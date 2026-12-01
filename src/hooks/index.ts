/** Pipeline hooks (Type B): in-process checks at the seven points in `src/ports/hook.ts`. */
export { createProtectedPathsHook, changedPaths } from './protected-paths';
export { redactText, redactWorkEvent, REDACTION_MARK } from './redact';
export { HookRegistrationError, HookRunner, type HookCall, type HookLogger, type HookVerdict } from './runner';
