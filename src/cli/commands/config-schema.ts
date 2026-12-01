import { listSettings, type Setting } from '../settings';
import type { CommandResult } from '../types';

export function configSchema(): CommandResult<{ settings: Setting[] }> {
  return { command: 'config schema', exitCode: 0, data: { settings: listSettings() }, problems: [] };
}
