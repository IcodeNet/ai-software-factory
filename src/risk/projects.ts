const PROJECT_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;

export class ProjectNotAllowedError extends Error {
  constructor(project: string) {
    super(`project ${PROJECT_PATTERN.test(project) ? project : '(invalid)'} is not on the risk allow-list`);
    this.name = 'ProjectNotAllowedError';
  }
}

/** An empty list allows nothing, so a fresh install reads no project until someone adds one. */
export function isProjectAllowed(project: string, allowList: readonly string[]): boolean {
  return PROJECT_PATTERN.test(project) && allowList.includes(project);
}

export function assertProjectAllowed(project: string, allowList: readonly string[]): void {
  if (!isProjectAllowed(project, allowList)) throw new ProjectNotAllowedError(project);
}
