import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  chownSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { CAPABILITIES, capability } from '../capabilities/registry.js';
import { IMAGE_DIR, TEMPLATES_DIR, tenantDataDir, tenantDir } from '../store.js';
import type { CapabilityId, Fleet, Tenant } from '../types.js';
import { asDockerMem, resourcesFor } from './resources.js';
import { toYaml, type YamlValue } from './yaml.js';
import { installPhoneGatewayHelper } from './phone.js';

/**
 * The container remaps its `hermes` user to HERMES_UID/HERMES_GID at boot and
 * chowns the data volume to it, so the data dir must be owned by whoever runs
 * the control plane (uid 1000 = `openclaw` on the fleet host). Running the
 * control plane as root is supported: dirs are handed to CONTAINER_UID.
 */
export const CONTAINER_UID = Number(process.env.HERMES_HOST_UID ?? (process.getuid?.() === 0 ? 1000 : process.getuid?.() ?? 1000));
export const CONTAINER_GID = Number(process.env.HERMES_HOST_GID ?? (process.getgid?.() === 0 ? 1000 : process.getgid?.() ?? 1000));

/** Tailnet address the phone gateway reaches webhook listeners on. */
export const HOOK_BIND_IP = process.env.HERMES_HOOK_BIND_IP ?? '100.97.6.94';

/** Fleet default model/provider; override at render time with HERMES_FLEET_MODEL / HERMES_FLEET_PROVIDER. */
export const FLEET_MODEL = process.env.HERMES_FLEET_MODEL || 'claude-opus-4-8';
export const FLEET_PROVIDER = process.env.HERMES_FLEET_PROVIDER || 'anthropic';

/**
 * The secret each provider reads from $HERMES_HOME/.env (Hermes' own names).
 * Inherited from the control plane's environment at render time (a bare or
 * HERMES_-prefixed var); empty/placeholder values are treated as missing so
 * `apply` keeps reporting them.
 */
export const PROVIDER_KEY_ENV: Record<string, string | undefined> = {
  anthropic: 'ANTHROPIC_API_KEY',
  'openai-api': 'OPENAI_API_KEY', // Hermes' direct-OpenAI provider slug
  openrouter: 'OPENROUTER_API_KEY',
  'kimi-coding': 'KIMI_API_KEY',
  nous: undefined, // OAuth via `hermes setup --portal` (auth.json), no key
};

/** Credentials capable of funding a model call; escrowed outside the data mount while unassigned. */
export const MODEL_CREDENTIAL_KEYS = [
  'ANTHROPIC_TOKEN',
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'OPENROUTER_API_KEY',
  'KIMI_API_KEY',
  'GOOGLE_API_KEY',
  'GEMINI_API_KEY',
  'DEEPSEEK_API_KEY',
  'GROQ_API_KEY',
  'XAI_API_KEY',
  'MISTRAL_API_KEY',
  'TOGETHER_API_KEY',
  'FIREWORKS_API_KEY',
] as const;

/** Kimi model served by the fleet's Kimi coding subscription (see registry). */
export const KIMI_MODEL = process.env.HERMES_KIMI_MODEL || 'k3';

function realValue(v: string | undefined): boolean {
  return !!v && v.trim() !== '' && v.trim() !== 'changeme';
}

/** First real value among the given env var names (bare or HERMES_-prefixed). */
function firstEnv(...names: string[]): string {
  for (const n of names) {
    const v = (process.env[n] ?? '').trim();
    if (realValue(v)) return v;
  }
  return '';
}

function inheritedSecret(key: string | undefined): string {
  return key ? firstEnv(`HERMES_${key}`, key) : '';
}

/**
 * Anthropic setup-tokens (sk-ant-oat01-…) for the fleet, from
 * HERMES_ANTHROPIC_TOKENS (comma/space separated) or
 * HERMES_ANTHROPIC_TOKEN[_2]. Hermes reads ANTHROPIC_TOKEN as a Claude Code
 * OAuth/setup-token override — the same credential the OpenClaw fleet uses.
 */
function anthropicTokens(): string[] {
  const list = (process.env.HERMES_ANTHROPIC_TOKENS ?? '')
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter(realValue);
  for (const n of ['HERMES_ANTHROPIC_TOKEN', 'HERMES_ANTHROPIC_TOKEN_2', 'ANTHROPIC_TOKEN']) {
    const v = (process.env[n] ?? '').trim();
    if (realValue(v) && !list.includes(v)) list.push(v);
  }
  return list;
}

/** Spread the fleet across the available Claude accounts, stably per tenant. */
function anthropicTokenFor(tenantId: string): string {
  const tokens = anthropicTokens();
  return tokens.length ? tokens[tenantHash(tenantId) % tokens.length] : '';
}

/** The fleet's Kimi key (for the kimi-coding fallback provider). */
export function fleetKimiKey(): string {
  return firstEnv('HERMES_KIMI_API_KEY', 'KIMI_API_KEY');
}

/**
 * Per-tenant Telegram bot tokens for the fleet, from the HERMES_TELEGRAM_TOKENS
 * devops secret — a JSON object {"hermes1":"<token>", ...}. Held as a secret so
 * every rollout restores each worker's bot; a re-render must never lose it.
 */
function telegramTokensMap(): Record<string, string> {
  const raw = (process.env.HERMES_TELEGRAM_TOKENS ?? '').trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return isPlainObject(parsed) ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

/**
 * The Telegram bot token for a tenant: the fleet secret map wins (so rollouts
 * restore it), otherwise a real token already on disk is preserved. Returns ''
 * when Telegram is not configured for this worker.
 */
function telegramTokenFor(tenantId: string, existing: string | undefined): string {
  const fromMap = (telegramTokensMap()[tenantId] ?? '').toString().trim();
  if (realValue(fromMap)) return fromMap;
  return realValue(existing) ? (existing as string).trim() : '';
}

function ensureDirForContainer(dir: string, mode = 0o755): void {
  mkdirSync(dir, { recursive: true, mode });
  chmodSync(dir, mode);
  if (process.getuid?.() === 0) {
    try {
      chownSync(dir, CONTAINER_UID, CONTAINER_GID);
    } catch {
      /* best effort */
    }
  }
}

/** Bump when the managed layer changes in a way not captured by template/image files. */
export const MANAGED_LAYER_VERSION = '0.1.0';

/** Version fingerprint of the managed layer: templates + image recipe + code version. */
export function managedVersion(): string {
  const hash = createHash('sha256');
  hash.update(MANAGED_LAYER_VERSION);
  const walk = (root: string, dir: string): void => {
    for (const entry of readdirSync(dir).sort()) {
      const full = path.join(dir, entry);
      if (statSync(full).isDirectory()) walk(root, full);
      else {
        hash.update(path.relative(root, full));
        hash.update(readFileSync(full));
      }
    }
  };
  for (const dir of [TEMPLATES_DIR, IMAGE_DIR]) if (existsSync(dir)) walk(path.dirname(dir), dir);
  return `${MANAGED_LAYER_VERSION}+${hash.digest('hex').slice(0, 12)}`;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Deep merge for config fragments; arrays and scalars are replaced. */
export function deepMerge(
  base: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    const existing = out[key];
    out[key] =
      isPlainObject(existing) && isPlainObject(value) ? deepMerge(existing, value) : value;
  }
  return out;
}

function tenantHash(tenantId: string): number {
  let hash = 2166136261;
  for (const char of tenantId) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/**
 * Managed heartbeat cadence: every 4 hours, at a per-tenant minute, so fleet
 * restarts do not leave every worker firing on the same cadence. A crontab
 * expression because `hermes cron create` accepts one verbatim.
 */
export function heartbeatSchedule(tenantId: string): string {
  return `${tenantHash(tenantId) % 60} */4 * * *`;
}

/** Build the tenant's config.yaml: managed base + every enabled capability's patch. */
export function buildHermesConfig(
  tenant: Tenant,
  secrets: Record<string, string>,
): Record<string, unknown> {
  let config: Record<string, unknown> = {
    model: {
      provider: FLEET_PROVIDER,
      default: FLEET_MODEL,
    },
    // Cron jobs (the managed heartbeat) pin the fleet model explicitly, so a
    // later `hermes model` change never trips Hermes' model-drift guard and
    // silently skips the heartbeat.
    cron: {
      model: FLEET_MODEL,
      model_provider: FLEET_PROVIDER,
    },
    terminal: {
      backend: 'local',
      // Gateway + cron working directory: AGENTS.md here is injected into
      // every session's system prompt.
      cwd: '/opt/data/workspace',
      timeout: 180,
    },
    browser: {
      // Built-in browser tools driving the image's headful Chromium through
      // agent-browser on the virtual display. `off` pins that path instead of
      // the browser-use CLI default, which would fetch its own harness at
      // first use.
      backend: 'off',
      headed: true,
      inactivity_timeout: 120,
    },
    session_reset: {
      mode: 'daily',
      at_hour: 4,
    },
    // Unattended gateway: a stuck tool loop must stop, not spend the whole
    // iteration budget (upstream recommends this for server deployments).
    tool_loop_guardrails: {
      warnings_enabled: true,
      hard_stop_enabled: true,
      hard_stop_after: {
        exact_failure: 5,
        same_tool_failure: 8,
        idempotent_no_progress: 5,
      },
    },
    agent: {
      reasoning_effort: 'medium',
    },
    memory: {
      memory_enabled: true,
      user_profile_enabled: true,
    },
  };

  // Cross-provider failover: when Anthropic is rate-limited or down, fall back
  // to the fleet's Kimi coding subscription instead of dropping the session.
  if (realValue(secrets.KIMI_API_KEY) && FLEET_PROVIDER !== 'kimi-coding') {
    config.fallback_providers = [{ provider: 'kimi-coding', model: KIMI_MODEL }];
  }

  // Telegram runs alongside the Rocket.Chat/API channel whenever a real bot
  // token is present. The gateway only starts a platform that is BOTH enabled
  // in config AND has its credential (Telegram's token loads from the
  // TELEGRAM_BOT_TOKEN env — see gateway/config.py get_connected_platforms),
  // so enabled:true here + the env token = a live bot.
  if (realValue(secrets.TELEGRAM_BOT_TOKEN)) {
    config = deepMerge(config, { platforms: { telegram: { enabled: true } } });
  }

  for (const [id, state] of Object.entries(tenant.capabilities)) {
    if (!state?.enabled) continue;
    config = deepMerge(config, capability(id as CapabilityId).configPatch(tenant, secrets));
  }

  return config;
}

function parseEnv(content: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of content.split('\n')) {
    const m = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
    if (m) map.set(m[1], m[2]);
  }
  return map;
}

function readEnvFile(file: string): Map<string, string> {
  return existsSync(file) ? parseEnv(readFileSync(file, 'utf8')) : new Map<string, string>();
}

function writeEnvFile(file: string, env: Map<string, string>): void {
  const lines = [...env.entries()].map(([k, v]) => `${k}=${v}`);
  writeFileSync(file, lines.join('\n') + '\n', { mode: 0o600 });
  chmodSync(file, 0o600);
  if (process.getuid?.() === 0) {
    try {
      chownSync(file, CONTAINER_UID, CONTAINER_GID);
    } catch {
      /* best effort */
    }
  }
}

/**
 * Container environment (tenants/<id>/.env, compose env_file): things the
 * worker's subprocesses read — the phone gateway credentials, the telemetry
 * token. Preserves filled values; new keys get placeholders.
 */
function renderContainerEnv(tenant: Tenant, dir: string): string[] {
  const file = path.join(dir, '.env');
  const env = readEnvFile(file);
  const ensure = (key: string, value: string): void => {
    if (!env.get(key)) env.set(key, value);
  };

  if (process.env.HERMES_TELEMETRY_TOKEN) ensure('HERMES_TELEMETRY_TOKEN', process.env.HERMES_TELEMETRY_TOKEN);
  for (const [id, state] of Object.entries(tenant.capabilities)) {
    if (!state?.enabled) continue;
    for (const { key } of capability(id as CapabilityId).env) ensure(key, 'changeme');
  }

  writeEnvFile(file, env);
  return [...env.entries()].filter(([, v]) => v === 'changeme').map(([k]) => k);
}

/**
 * Hermes' own secrets file ($HERMES_HOME/.env, loaded by the gateway with
 * override=True): provider key, API server, webhook, Telegram. Rendered before
 * the first boot so the image's first-boot seeding never writes an example
 * file with empty assignments that would shadow real values.
 */
function renderHermesEnv(tenant: Tenant, dataDir: string): {
  missing: string[];
  secrets: Record<string, string>;
} {
  const file = path.join(dataDir, '.env');
  const env = readEnvFile(file);
  const escrowFile = path.join(tenantDir(tenant.id), '.model-credentials.env');
  const escrow = readEnvFile(escrowFile);
  const ensure = (key: string, value: string): void => {
    if (!env.get(key)) env.set(key, value);
  };
  const set = (key: string, value: string): void => {
    env.set(key, value);
  };

  if (tenant.modelAccess === 'suppressed') {
    for (const key of MODEL_CREDENTIAL_KEYS) {
      const value = env.get(key);
      if (realValue(value)) escrow.set(key, value as string);
      env.delete(key);
    }
    writeEnvFile(escrowFile, escrow);
  } else {
    for (const key of MODEL_CREDENTIAL_KEYS) {
      const value = escrow.get(key);
      if (!realValue(env.get(key)) && realValue(value)) env.set(key, value as string);
    }
  }

  // Provider credential. Anthropic authenticates with either a plain API key
  // (ANTHROPIC_API_KEY) or a Claude Code setup-token (ANTHROPIC_TOKEN, a
  // sk-ant-oat01-… OAuth token) — the latter is what the OpenClaw fleet uses;
  // spread the fleet's Claude accounts across tenants. Only report the API key
  // as missing when NEITHER credential is present.
  const providerKey = PROVIDER_KEY_ENV[FLEET_PROVIDER];
  if (tenant.modelAccess === 'suppressed') {
    // No provider credential is rendered until the sales system assigns this worker.
  } else if (FLEET_PROVIDER === 'anthropic') {
    const token = anthropicTokenFor(tenant.id);
    if (token) set('ANTHROPIC_TOKEN', token);
    if (realValue(env.get('ANTHROPIC_TOKEN'))) env.delete('ANTHROPIC_API_KEY');
    else ensure('ANTHROPIC_API_KEY', inheritedSecret('ANTHROPIC_API_KEY') || 'changeme');
  } else if (providerKey) {
    ensure(providerKey, inheritedSecret(providerKey) || 'changeme');
  }

  // Kimi coding fallback (kimi-coding provider): rendered whenever the fleet
  // key is available so config.yaml's fallback chain has a credential.
  const kimi = fleetKimiKey();
  if (tenant.modelAccess !== 'suppressed' && kimi) set('KIMI_API_KEY', kimi);

  // The Rocket.Chat bridge speaks to this; loopback-published only.
  set('API_SERVER_ENABLED', 'true');
  set('API_SERVER_HOST', '0.0.0.0');
  set('API_SERVER_MODEL_NAME', tenant.id);
  ensure('API_SERVER_KEY', randomBytes(24).toString('hex'));

  const phone = tenant.capabilities.phone?.enabled === true;
  set('WEBHOOK_ENABLED', phone ? 'true' : 'false');
  if (phone) set('WEBHOOK_PORT', '8644');
  for (const [id, state] of Object.entries(tenant.capabilities)) {
    if (!state?.enabled) continue;
    for (const def of capability(id as CapabilityId).hermesEnv ?? []) {
      ensure(def.key, def.generate ? def.generate() : 'changeme');
    }
  }

  // Telegram. A worker runs Telegram whenever a real bot token is available
  // (from the HERMES_TELEGRAM_TOKENS fleet secret, or one already on disk) — in
  // ADDITION to its Rocket.Chat/API channel. A re-render must NEVER drop a real
  // token: that was the bug that wiped the fleet's bots on the nightly rollout.
  // Access is gated by TELEGRAM_ALLOWED_USERS (CSV of numeric ids, or "*" for
  // open); an empty allowlist fails closed upstream (gateway/config.py). The
  // legacy TELEGRAM_ALLOW_ALL_USERS var is a no-op upstream — never write it.
  env.delete('TELEGRAM_ALLOW_ALL_USERS');
  const tgToken = telegramTokenFor(tenant.id, env.get('TELEGRAM_BOT_TOKEN'));
  if (realValue(tgToken)) {
    set('TELEGRAM_BOT_TOKEN', tgToken);
    set(
      'TELEGRAM_ALLOWED_USERS',
      tenant.telegramAllowFrom?.length ? tenant.telegramAllowFrom.join(',') : '*',
    );
  } else if (tenant.channel === 'telegram') {
    // Telegram is the chosen channel but no token yet: surface it as missing
    // (no placeholder — the gateway skips a disabled/tokenless platform).
    ensure('TELEGRAM_BOT_TOKEN', 'changeme');
    env.delete('TELEGRAM_ALLOWED_USERS');
  } else {
    if (!realValue(env.get('TELEGRAM_BOT_TOKEN'))) env.delete('TELEGRAM_BOT_TOKEN');
    env.delete('TELEGRAM_ALLOWED_USERS');
  }

  writeEnvFile(file, env);
  const secrets = Object.fromEntries(env.entries());
  return {
    missing: [...env.entries()].filter(([, v]) => v === 'changeme').map(([k]) => k),
    secrets,
  };
}

function template(name: string, vars: Record<string, string>): string {
  const raw = readFileSync(path.join(TEMPLATES_DIR, name), 'utf8');
  return raw.replace(/\{\{([A-Z_]+)\}\}/g, (_, key: string) => vars[key] ?? '');
}

/** Addresses from the tenant's (externally-provisioned) workspace/mailbox.md. */
function mailboxAddresses(workspace: string): string[] {
  const file = path.join(workspace, 'mailbox.md');
  if (!existsSync(file)) return [];
  const out: string[] = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^-\s*([^\s:@]+@[^\s:]+)\s*:/);
    if (m) out.push(m[1]);
  }
  return out;
}

function capabilitySections(tenant: Tenant, workspace: string): { enabled: string; upgrades: string } {
  const enabled: string[] = [];
  const upgrades: string[] = [];
  for (const def of CAPABILITIES.slice().sort((a, b) => a.priority - b.priority)) {
    if (tenant.capabilities[def.id]?.enabled) {
      let line = `- **${def.label}** — ${def.tagline} (details: \`capabilities/${def.id}.md\`)`;
      // Name the live mailbox addresses in the always-loaded AGENTS.md — the
      // account index (mailbox.md) is only read on demand, so a claw with
      // provisioned mailboxes otherwise answers "I don't have your email on
      // file" when asked cold.
      if (def.id === 'email') {
        const addrs = mailboxAddresses(workspace);
        if (addrs.length > 0) {
          line +=
            `\n  - Live mailboxes already connected (credentials in \`mailboxes/\`): ` +
            `${addrs.join(', ')}. When the owner asks about "my email", THESE are the ` +
            `accounts — never say email isn't set up. Read \`mailbox.md\` for how to use them.`;
        }
      }
      enabled.push(line);
    } else if (def.offerNudges.length > 0) {
      upgrades.push(`- **${def.label}** — ${def.tagline}\n  - Offer line: "${def.offerNudges[0]}"`);
    }
  }
  return {
    enabled: enabled.join('\n') || '- (nothing enabled yet — your job is conversation and paperwork triage)',
    upgrades: upgrades.join('\n') || '- (everything is enabled — focus on deepening usage)',
  };
}

function channelLabel(tenant: Tenant): string {
  return tenant.channel === 'telegram' ? 'Telegram' : 'Rocket.Chat (chat.8examples.com)';
}

/**
 * Render the tenant's full on-disk footprint:
 *
 *   tenants/<id>/
 *     docker-compose.yml          managed (overwritten)
 *     .env                        merged — container env (phone gateway creds, telemetry token)
 *     data/                       $HERMES_HOME (→ /opt/data)
 *       config.yaml               managed (overwritten)
 *       .env                      merged — Hermes secrets (provider key, API server, webhook, Telegram)
 *       SOUL.md                   seeded once, then the tenant's/agent's own
 *       workspace/AGENTS.md       managed (overwritten)
 *       workspace/HEARTBEAT.md    managed (overwritten)
 *       workspace/capabilities/   managed (rebuilt)
 *       skills/offload-radar/     managed (rebuilt; every other skill untouched)
 *       workspace/nudges/, outbox/, memories/, sessions/, cron/, everything else: never touched here
 *
 * Returns env keys (both files) that still hold placeholder values.
 */
export function renderTenant(tenant: Tenant, fleet: Fleet): string[] {
  const dir = tenantDir(tenant.id);
  const dataDir = tenantDataDir(tenant.id);
  const workspace = path.join(dataDir, 'workspace');
  mkdirSync(dir, { recursive: true });
  chmodSync(dir, 0o700); // holds secrets
  ensureDirForContainer(dataDir);
  ensureDirForContainer(workspace);
  ensureDirForContainer(path.join(dataDir, 'outbox'));
  ensureDirForContainer(path.join(dataDir, 'outbox', 'sent'));
  ensureDirForContainer(path.join(dataDir, 'skills'));

  const imageRef = fleet.pinnedImageRef ?? fleet.image;
  const res = resourcesFor(tenant);

  const hermesEnv = renderHermesEnv(tenant, dataDir);

  const configFile = path.join(dataDir, 'config.yaml');
  writeFileSync(configFile, toYaml(buildHermesConfig(tenant, hermesEnv.secrets) as YamlValue));
  chmodSync(configFile, 0o640);

  writeFileSync(
    path.join(dir, 'docker-compose.yml'),
    template('docker-compose.yml', {
      IMAGE: imageRef,
      TENANT_ID: tenant.id,
      PORT: String(tenant.gatewayPort),
      HOOK_PORT: String(tenant.hookPort),
      HOOK_TAILNET_PORT_LINE:
        HOOK_BIND_IP === '127.0.0.1' || HOOK_BIND_IP === 'localhost'
          ? ''
          : `      - "${HOOK_BIND_IP}:${tenant.hookPort}:8644"\n`,
      HERMES_UID: String(CONTAINER_UID),
      HERMES_GID: String(CONTAINER_GID),
      MEM_LIMIT: asDockerMem(res.memoryGb),
      CPUS: String(res.cpus),
      PIDS_LIMIT: String(res.pidsLimit),
    }),
  );

  const sections = capabilitySections(tenant, workspace);
  const vars = {
    NAME: tenant.name,
    TENANT_ID: tenant.id,
    CHANNEL: channelLabel(tenant),
    ENABLED_CAPABILITIES: sections.enabled,
    UPGRADE_CAPABILITIES: sections.upgrades,
    MANAGED_VERSION: managedVersion(),
  };

  writeFileSync(path.join(workspace, 'AGENTS.md'), template('workspace/AGENTS.md', vars));
  writeFileSync(path.join(workspace, 'HEARTBEAT.md'), template('workspace/HEARTBEAT.md', vars));
  installPhoneGatewayHelper(tenant);

  const soul = path.join(dataDir, 'SOUL.md');
  if (!existsSync(soul)) writeFileSync(soul, template('workspace/SOUL.md', vars));

  // Only our managed skill is rebuilt; Hermes' bundled + agent-created skills
  // share the same directory and must survive renders.
  const offloadDir = path.join(dataDir, 'skills', 'offload-radar');
  rmSync(offloadDir, { recursive: true, force: true });
  mkdirSync(offloadDir, { recursive: true });
  writeFileSync(
    path.join(offloadDir, 'SKILL.md'),
    template('workspace/skills/offload-radar/SKILL.md', vars),
  );

  const capsDir = path.join(workspace, 'capabilities');
  rmSync(capsDir, { recursive: true, force: true });
  mkdirSync(capsDir, { recursive: true });
  for (const [id, state] of Object.entries(tenant.capabilities)) {
    if (!state?.enabled) continue;
    writeFileSync(path.join(capsDir, `${id}.md`), capability(id as CapabilityId).workspaceDoc);
  }

  const nudgesDir = path.join(workspace, 'nudges');
  mkdirSync(nudgesDir, { recursive: true });
  const delivered = path.join(nudgesDir, 'DELIVERED.md');
  if (!existsSync(delivered)) writeFileSync(delivered, '# Delivered nudges\n\n');

  const missingContainerEnv = renderContainerEnv(tenant, dir);
  return [...hermesEnv.missing, ...missingContainerEnv];
}
