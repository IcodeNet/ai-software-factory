export const CHANGE_RISK_MODES = ['off', 'note', 'hold'] as const;
export type ChangeRiskMode = (typeof CHANGE_RISK_MODES)[number];
