import assert from 'assert';
import { handleVersionHelp } from '../../../src/setup/version-help.ts';

describe('setup/version-help', () => {
  it('help names the private configuration file location and authorization-server mode (no DCR)', () => {
    const { handled, output } = handleVersionHelp(['--help']);
    assert.strictEqual(handled, true);
    assert.ok(output?.includes('~/.config/mcp-z/mcp-drive/.env'));
    assert.ok(output?.includes('authorization-server'));
    assert.ok(!output?.includes('--dcr-store-uri'));
    assert.ok(!output?.includes('DCR_STORE_URI'));
  });
});
