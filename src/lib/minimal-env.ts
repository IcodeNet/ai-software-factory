/** Fallbacks for a parent shell that has no PATH or HOME, such as a container started with an empty environment. */
const DEFAULT_PATH = '/usr/local/bin:/usr/bin:/bin';
const DEFAULT_HOME = '/tmp';

/** Only PATH and HOME from the parent, so a child program never sees the gateway's secrets. */
export function minimalEnv(parent: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { PATH: parent.PATH ?? DEFAULT_PATH, HOME: parent.HOME ?? DEFAULT_HOME };
}
