// One token per client. Only SHA-256 hashes are stored; the token itself is written once to a 0600 file.
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { BlockList, isIPv6 } from 'node:net';

export const ROLES = ['send', 'receive', 'control', 'runner'];
const hash = (token) => createHash('sha256').update(token).digest('hex');

export function readTokens(dataDir) {
  const file = join(dataDir, 'tokens.json');
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : [];
}

function writeTokens(dataDir, tokens) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const file = join(dataDir, 'tokens.json');
  writeFileSync(`${file}.tmp`, `${JSON.stringify(tokens, null, 2)}\n`, { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
}

export function addToken(dataDir, name, role, out) {
  if (!/^[a-z0-9][a-z0-9._-]{0,39}$/i.test(name)) throw new Error('name: letters, digits, . _ - (max 40)');
  if (name === 'owner') throw new Error('"owner" is reserved for answers given by the human');
  const roles = role.split(',');
  if (!roles.every((r) => ROLES.includes(r))) throw new Error(`roles must be out of: ${ROLES.join(', ')}`);
  // A coding session must never be able to read the inbox, steer sessions or pose as a host.
  if (roles.length > 1 && roles.some((r) => r === 'send' || r === 'runner')) throw new Error('send and runner tokens have only one role');
  const token = randomBytes(32).toString('base64url');
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${token}\n`, { mode: 0o600, flag: 'wx' });
  writeTokens(dataDir, [...readTokens(dataDir).filter((t) => t.name !== name), { name, roles, sha256: hash(token) }]);
}

export function removeToken(dataDir, name) {
  writeTokens(dataDir, readTokens(dataDir).filter((t) => t.name !== name));
}

export function authenticate(dataDir, header) {
  const match = /^Bearer\s+(\S+)$/i.exec(header ?? '');
  if (!match) return null;
  const digest = hash(match[1]);
  const found = readTokens(dataDir).find((t) => t.sha256 === digest);
  return found ? { name: found.name, roles: found.roles } : null;
}

// Loopback, RFC 1918, IPv6 ULA and the CGNAT range Tailscale uses.
export const PRIVATE_CIDRS = '127.0.0.0/8,::1/128,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,100.64.0.0/10,fc00::/7';

export function networkFilter(cidrs = PRIVATE_CIDRS) {
  const list = new BlockList();
  for (const cidr of cidrs.split(',').map((c) => c.trim()).filter(Boolean)) {
    const [address, bits] = cidr.split('/');
    list.addSubnet(address, Number(bits), isIPv6(address) ? 'ipv6' : 'ipv4');
  }
  return (address = '') => {
    const ip = address.replace(/^::ffff:(?=\d+\.)/, '');
    return list.check(ip, isIPv6(ip) ? 'ipv6' : 'ipv4');
  };
}
