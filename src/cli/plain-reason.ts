/**
 * Turns the validator's wording into a sentence a person can act on. Each rule matches one known message shape; an
 * unknown shape is returned as it came, so nothing is hidden.
 */
export function plainReason(issue: string): string {
  const trimmed = issue.trim();
  const rules: ReadonlyArray<[RegExp, (m: RegExpExecArray) => string]> = [
    [/^Invalid input: expected number, received NaN$/, () => 'must be a number'],
    [/^Invalid input: expected int, received number$/, () => 'must be a whole number, with no decimals'],
    [/^Too small: expected number to be >=(.+)$/, (m) => `must be ${m[1]} or more`],
    [/^Too small: expected number to be >(.+)$/, (m) => `must be more than ${m[1]}`],
    [/^Too big: expected number to be <=(.+)$/, (m) => `must be ${m[1]} or less`],
    [/^Too big: expected number to be <(.+)$/, (m) => `must be less than ${m[1]}`],
    [/^Invalid option: expected one of (.+)$/, (m) => `must be one of: ${m[1]?.split('|').map((choice) => choice.replace(/^"|"$/g, '')).join(', ')}`],
    [/^Invalid URL$/, () => 'must be a web address such as http://localhost:8080'],
    [/^Invalid input$/, () => 'is not an accepted value'],
  ];
  for (const [pattern, say] of rules) {
    const match = pattern.exec(trimmed);
    if (match !== null) return say(match);
  }
  return trimmed;
}
