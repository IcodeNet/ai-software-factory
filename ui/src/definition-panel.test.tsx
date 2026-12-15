import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DefinitionPanel, type DefinitionInfo } from './definition-panel';

const VALID: DefinitionInfo = { path: '/work/acme/factory.json', valid: true, name: 'acme-widgets', description: 'Acme Widgets factory', problems: [], keys: ['CHANGE_RISK_MODE', 'GATE_EXPIRY_HOURS'], overridden: [{ key: 'CHANGE_RISK_MODE', by: 'shell' }] };
const INVALID: DefinitionInfo = { path: '/work/acme/factory.json', valid: false, name: null, description: null, problems: [{ message: 'FACTORY_DEFINITION (/work/acme/factory.json): (root): Unrecognized key: "extra"', fix: "npm run factory -- definition validate --file '/work/acme/factory.json'" }], keys: [], overridden: [] };

describe('DefinitionPanel', () => {
  it('should show the name, description, absolute path and valid state when the file is valid', () => {
    const html = renderToStaticMarkup(<DefinitionPanel definition={VALID} />);

    expect([html.includes('acme-widgets'), html.includes('Acme Widgets factory'), html.includes('/work/acme/factory.json'), html.includes('✓ valid')]).toEqual([true, true, true, true]);
  });

  it('should list the keys it sets and mark the one the shell wins', () => {
    const html = renderToStaticMarkup(<DefinitionPanel definition={VALID} />);

    expect([html.includes('It sets 2 settings; 1 of them are set again locally'), html.includes('<code>CHANGE_RISK_MODE</code><span class="warn"> (the shell wins)</span>'), html.includes('<code>GATE_EXPIRY_HOURS</code></li>')]).toEqual([true, true, true]);
  });

  it('should show each problem with its validate Fix when the file is invalid', () => {
    const html = renderToStaticMarkup(<DefinitionPanel definition={INVALID} />);

    expect([html.includes('✗ not valid'), html.includes('Unrecognized key: &quot;extra&quot;'), html.includes('It sets')]).toEqual([true, true, false]);
  });
});
