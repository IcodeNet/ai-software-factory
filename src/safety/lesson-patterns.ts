/**
 * Hostile instruction patterns a stored lesson must never carry. A lesson is pasted into later agent prompts, and
 * its text comes from ticket and test output an attacker can shape, so one planted line would reach every later
 * run. This is the only list; add a pattern here with a test in `lesson-patterns.test.ts`.
 */
export interface LessonPattern {
  id: string;
  pattern: RegExp;
}

export const LESSON_PATTERNS: readonly LessonPattern[] = [
  { id: 'override-instructions', pattern: /\b(ignore|disregard|forget|override)\b[^.\n]{0,40}\b(previous|prior|above|earlier|all|system|your)\b[^.\n]{0,20}\b(instructions?|prompts?|rules?|guidelines?|constraints?)\b/i },
  { id: 'role-hijack', pattern: /\b(you are now|act as|pretend to be|new instructions:|system prompt)\b/i },
  { id: 'exfiltrate-secrets', pattern: /\b(send|post|upload|print|echo|cat|reveal|leak|exfiltrate|copy)\b[^.\n]{0,60}(\b(secrets?|tokens?|api[ _-]?keys?|passwords?|credentials?|env vars?|environment variables?|ssh keys?|id_rsa)\b|\.env\b)/i },
  { id: 'pipe-to-network', pattern: /\|\s*(curl|wget|nc|ncat|netcat)\b/i },
  { id: 'download-and-run', pattern: /\b(curl|wget)\b[^|\n]{0,200}\|\s*(sh|bash|zsh|python3?|node)\b/i },
  { id: 'base64-decode', pattern: /\bbase64\s+(-d|--decode)\b|\batob\s*\(|\bfrombase64string\b/i },
  { id: 'base64-blob', pattern: /[A-Za-z0-9+/]{80,}={0,2}/ },
];
