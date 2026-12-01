import type { NOTIFY_ADAPTER_IDS } from '../../config/env';
import type { NotifyPort } from '../../ports/notify';
import { FileNotifyAdapter } from './file';
import { StdoutNotifyAdapter } from './stdout';

export type NotifyAdapterId = (typeof NOTIFY_ADAPTER_IDS)[number];

export interface NotifySettings {
  NOTIFY_ADAPTER: NotifyAdapterId;
  NOTIFY_DIR: string;
}

export function buildNotifyAdapter(settings: NotifySettings): NotifyPort {
  return settings.NOTIFY_ADAPTER === 'stdout' ? new StdoutNotifyAdapter() : new FileNotifyAdapter({ dir: settings.NOTIFY_DIR });
}
