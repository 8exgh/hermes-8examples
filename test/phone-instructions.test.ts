import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { renderTenant } from '../src/provisioner/render.js';
import { installPhoneGatewayHelper } from '../src/provisioner/phone.js';
import { tenantDataDir, tenantDir } from '../src/store.js';
import type { Fleet, Tenant } from '../src/types.js';

const fleet: Fleet = { image: 'test/hermes', baseImage: 'test/base', nextPort: 1 };

test('future Hermes provisioning and documentation-only refresh preserve phone tasks, persona configuration and owner text', (t) => {
  const tenant: Tenant = {
    id: 'phone-guide-test', name: 'Phone guide test', contact: {}, channel: 'rocketchat',
    gatewayPort: 39991, hookPort: 40991, tier: 'container', createdAt: new Date().toISOString(),
    capabilities: { phone: { enabled: true } }, nudgeLog: [], modelAccess: 'assigned',
  };
  const root = tenantDir(tenant.id), data = tenantDataDir(tenant.id), workspace = path.join(data, 'workspace');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  renderTenant(tenant, fleet);
  assert.match(readFileSync(path.join(workspace, 'phone/API.md'), 'utf8'), /POST \/voice-config/);
  assert.equal(existsSync(path.join(workspace, 'phone/gateway.mjs')), true);
  const agents = path.join(workspace, 'AGENTS.md');
  writeFileSync(agents, readFileSync(agents, 'utf8') + '\nOwner instruction that must survive.\n');
  writeFileSync(path.join(workspace, 'phone/TASKS.md'), 'Outstanding callback\n');
  const config = readFileSync(path.join(data, 'config.yaml'));
  const env = readFileSync(path.join(data, '.env'));
  const instructions = readFileSync(agents, 'utf8');
  installPhoneGatewayHelper(tenant);
  installPhoneGatewayHelper(tenant);
  assert.equal(readFileSync(agents, 'utf8'), instructions);
  assert.equal(instructions.match(/managed-phone-api:start/g)?.length, 1);
  assert.deepEqual(readFileSync(path.join(data, 'config.yaml')), config);
  assert.deepEqual(readFileSync(path.join(data, '.env')), env);
  assert.equal(readFileSync(path.join(workspace, 'phone/TASKS.md'), 'utf8'), 'Outstanding callback\n');
  tenant.capabilities.phone = { enabled: false };
  installPhoneGatewayHelper(tenant);
  assert.match(readFileSync(agents, 'utf8'), /Phone capability is disabled/);
  assert.match(readFileSync(agents, 'utf8'), /Owner instruction that must survive/);
  assert.equal(readFileSync(agents, 'utf8').match(/managed-phone-api:start/g)?.length, 1);
  assert.deepEqual(readFileSync(path.join(data, 'config.yaml')), config);
  const guide = path.join(workspace, 'phone/API.md');
  rmSync(guide);
  symlinkSync(agents, guide);
  const before = readFileSync(agents, 'utf8');
  assert.throws(() => installPhoneGatewayHelper(tenant), /symbolic link/);
  assert.equal(readFileSync(agents, 'utf8'), before);
});

test('a future phone-disabled Hermes receives instructions without enabling phone access', (t) => {
  const tenant: Tenant = {
    id: 'phone-guide-disabled-test', name: 'Phone disabled', contact: {}, channel: 'rocketchat',
    gatewayPort: 39990, hookPort: 40990, tier: 'container', createdAt: new Date().toISOString(),
    capabilities: {}, nudgeLog: [], modelAccess: 'suppressed',
  };
  t.after(() => rmSync(tenantDir(tenant.id), { recursive: true, force: true }));
  renderTenant(tenant, fleet);
  const workspace = path.join(tenantDataDir(tenant.id), 'workspace');
  assert.match(readFileSync(path.join(workspace, 'AGENTS.md'), 'utf8'), /Phone capability is disabled/);
  assert.equal(existsSync(path.join(workspace, 'phone/API.md')), true);
  assert.equal(existsSync(path.join(workspace, 'phone/gateway.mjs')), false);
  assert.equal(tenant.capabilities.phone?.enabled, undefined);
});
