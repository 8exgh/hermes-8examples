import { constants, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, chmodSync, chownSync, openSync, closeSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { TEMPLATES_DIR, tenantDataDir } from '../store.js';
import type { Tenant } from '../types.js';

function safePath(file: string): void {
  let current = path.parse(path.resolve(file)).root;
  for (const part of path.resolve(file).slice(current.length).split(path.sep)) {
    current = path.join(current, part);
    try {
      if (lstatSync(current).isSymbolicLink()) throw new Error('Phone instructions cannot follow a symbolic link');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
  }
}

function read(file: string): string | undefined {
  safePath(file);
  if (!existsSync(file)) return undefined;
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { return readFileSync(fd, 'utf8'); } finally { closeSync(fd); }
}

function replace(file: string, next: string, expected?: { text: string | undefined }): void {
  const before = expected ? expected.text : read(file);
  if (before === next) return;
  safePath(file);
  const parent = path.dirname(file);
  if (!existsSync(parent)) {
    const owner = statSync(path.dirname(parent));
    mkdirSync(parent, { recursive: true });
    chownSync(parent, owner.uid, owner.gid);
  }
  const prior = existsSync(file) ? statSync(file) : undefined;
  const temporary = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(temporary, next, { flag: 'wx', mode: prior ? prior.mode & 0o777 : 0o644 });
    if (prior) {
      chmodSync(temporary, prior.mode & 0o777);
      chownSync(temporary, prior.uid, prior.gid);
    } else {
      const owner = statSync(parent);
      chownSync(temporary, owner.uid, owner.gid);
    }
    if (read(file) !== before) throw new Error('Phone instructions changed during update; retry without overwriting owner edits');
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/** Documentation-only refresh; never renders config, changes credentials, or restarts a worker. */
export function installPhoneGatewayHelper(tenant: Tenant): void {
  const workspace = path.join(tenantDataDir(tenant.id), 'workspace');
  const asset = (name: string) => readFileSync(path.join(TEMPLATES_DIR, 'workspace/phone', name), 'utf8');
  replace(path.join(workspace, 'phone/API.md'), asset('API.md'));
  if (tenant.capabilities.phone?.enabled) replace(path.join(workspace, 'phone/gateway.mjs'), asset('gateway.mjs'));
  const agents = path.join(workspace, 'AGENTS.md');
  const original = read(agents);
  const before = original ?? '';
  const notice = asset('NOTICE.md').replace('{{PHONE_CAPABILITY}}', tenant.capabilities.phone?.enabled ? 'enabled' : 'disabled');
  const marker = /<!-- managed-phone-api:start -->[\s\S]*?<!-- managed-phone-api:end -->\n?/g;
  if ((before.match(marker)?.length ?? 0) > 1) throw new Error('Duplicate phone instruction blocks require review');
  const after = marker.test(before) ? before.replace(marker, notice) : before.trimEnd() + '\n\n' + notice;
  replace(agents, after, { text: original });
}
