import { describe, expect, it } from 'vitest';
import { RoutingRulesError } from '../router/rules';
import { checkRoutingRules } from './routing-checks';

describe('checkRoutingRules', () => {
  it('should add no check when ROUTING_RULES_PATH is unset', () => {
    expect(checkRoutingRules(undefined, { loadRules: () => ({}) })).toEqual([]);
  });

  it('should pass naming the file when the rules load', () => {
    expect(checkRoutingRules('rules.json', { loadRules: () => ({}) })).toEqual([{ name: 'routing-rules', ok: true, required: true, detail: 'rules.json' }]);
  });

  it('should fail listing every problem when the rules file is invalid', () => {
    const loadRules = () => {
      throw new RoutingRulesError('rules.json', ['rules.0.id: duplicate rule id a', 'rules.1: the last rule must have "default": true so every event goes somewhere']);
    };

    expect(checkRoutingRules('rules.json', { loadRules })).toEqual([
      { name: 'routing-rules', ok: false, required: true, detail: 'rules.json: rules.0.id: duplicate rule id a; rules.1: the last rule must have "default": true so every event goes somewhere' },
    ]);
  });
});
