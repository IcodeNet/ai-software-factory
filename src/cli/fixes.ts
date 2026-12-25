import { CLI } from './types';

/** Secrets the factory owns and can be made locally; the rest are issued by an outside service. */
const GENERATED_SECRETS = ['WEBHOOK_SECRET', 'EVENTS_READ_TOKEN', 'GATE_APPROVE_TOKEN'];

/** Secrets the gateway and a second program must both hold with the SAME value. */
const SHARED_WITH_GATEWAY = ['EVENTS_READ_TOKEN'];

/**
 * One line that is safe to paste in every shell: it makes the value the first time, keeps it in a file only the
 * owner can read, and reads it back after that. A fresh random value per shell would never match.
 */
export function sharedSecretFix(name: string): string {
  const file = `~/.config/ai-software-factory/${name.toLowerCase()}`;
  return `mkdir -p ~/.config/ai-software-factory && { [ -s ${file} ] || (umask 077 && openssl rand -hex 32 > ${file}); } && export ${name}="$(cat ${file})"   # paste this same line in the shell that starts the gateway and in the shell that starts the ui; restart both`;
}

/** For a gateway started without a shared secret the ui already holds: the same make-once line, aimed at the gateway's shell only. */
export function gatewaySecretFix(name: string): string {
  return `${sharedSecretFix(name).split('   # ')[0] ?? ''}   # set ${name} in the shell that starts the gateway and restart it; it must be the same value the ui has, so if the ui read it from .env, export that value instead`;
}

/** A shell line that sets a secret for this session only; it never contains a value. */
export function secretFix(name: string): string {
  if (SHARED_WITH_GATEWAY.includes(name)) return sharedSecretFix(name);
  if (GENERATED_SECRETS.includes(name)) return `export ${name}="$(openssl rand -hex 32)"   # this shell session only; keep it in your secret store`;
  return `read -rs ${name} && export ${name}   # paste it when asked; it is not echoed or saved`;
}

export function secretWhere(name: string): string {
  return `${name} is a secret, so the factory never writes or shows it. Set it in your shell for the session, in your secret store, or add the line to your private .env yourself.`;
}

/**
 * A real value with a space or shell character is wrapped in single quotes, so the pasted line reaches the CLI as
 * one argument. A `<placeholder>` is a hint to replace, so it stays as it is.
 */
export function setFix(name: string, example: string): string {
  const isPlaceholder = /^<[^<>]*>$/.test(example);
  const isPlain = /^[A-Za-z0-9_./:@%+,=-]*$/.test(example);
  const pair = isPlaceholder || isPlain ? `${name}=${example}` : `'${name}=${example.replace(/'/g, "'\\''")}'`;
  return `${CLI} config set ${pair}`;
}

/** Single quotes keep a path with spaces as one argument when the Fix line is pasted. */
export const shellQuote = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`;

export function unsetFix(name: string): string {
  return `${CLI} config unset ${name}`;
}

/** Placeholder shown in a Fix line, picked from the setting's type so the line reads as a real example. */
/** A real value for settings whose type alone gives only a hint such as `<value>`. */
const KEY_EXAMPLES: Readonly<Record<string, string>> = { BASE_BRANCH: 'main', MAX_ATTEMPTS: '3', REVIEW_MAX_REASKS: '1', HOOKS_ENABLED: 'protected-paths', SCAN_ADAPTERS: 'stryker', SCAN_SCHEDULE: 'testing=weekly', COMMIT_AUTHOR_NAME: 'Acme Bot', COMMIT_AUTHOR_EMAIL: 'bot@example.com', TICKET_URL: 'https://tracker.example.com', OTEL_EXPORTER_OTLP_TIMEOUT: '10000', CHAT_ALLOWED_WORKSPACES: 'T0ACME001' };

export function exampleFor(type: string, allowed: string[] | undefined, key?: string): string {
  const known = key === undefined ? undefined : KEY_EXAMPLES[key];
  if (known !== undefined) return known;
  if (allowed !== undefined && allowed.length > 0) return allowed[0] ?? '<value>';
  const examples: Record<string, string> = { integer: '1', number: '0.5', boolean: 'true', url: 'http://localhost:8080', path: './path/to/folder', list: 'a,b', size: '256kb' };
  return examples[type] ?? '<value>';
}
