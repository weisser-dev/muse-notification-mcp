// Files travelling with a message. The hub accepts base64 data or a URL reference only: it never reads paths and
// never fetches URLs. Paths are turned into data on the sender's own machine (stdio MCP and CLI).
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, extname, sep } from 'node:path';
import { HubError } from './errors.js';

export const MAX_FILES = 10;
export const MAX_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 10 * 1024 * 1024;

const TYPES = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.pdf': 'application/pdf', '.txt': 'text/plain', '.log': 'text/plain', '.md': 'text/markdown', '.json': 'application/json',
  '.csv': 'text/csv', '.diff': 'text/x-diff', '.patch': 'text/x-diff', '.zip': 'application/zip',
};

/** The type the bytes actually have, for the image formats a client may render inline. */
export function sniffImage(buffer) {
  if (buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (/^GIF8[79]a/.test(buffer.subarray(0, 6).toString('latin1'))) return 'image/gif';
  if (buffer.subarray(0, 4).toString('latin1') === 'RIFF' && buffer.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return null;
}

const safeName = (name) => basename(String(name ?? '')).replace(/[^\p{L}\p{N} ._-]/gu, '_').replace(/^\.+/, '').slice(0, 120) || 'file';

export function parseAttachments(list = []) {
  if (!Array.isArray(list) || list.length > MAX_FILES) throw new HubError(400, `at most ${MAX_FILES} attachments`);
  let total = 0;
  return list.map((item) => {
    if (item?.path) throw new HubError(400, 'the hub does not read paths: send data, or use the stdio MCP server or CLI');
    if (Boolean(item?.data) === Boolean(item?.url)) throw new HubError(400, 'attachment needs exactly one of data or url');
    if (item.url) {
      const url = new URL(item.url);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
        throw new HubError(400, 'attachment url must be http(s) without credentials');
      }
      return { name: safeName(item.name ?? url.pathname), mime_type: item.mime_type ?? null, url: url.href, size: null, data: null };
    }
    if (!/^[A-Za-z0-9+/\s]*={0,2}$/.test(item.data)) throw new HubError(400, 'attachment data must be base64');
    const data = Buffer.from(item.data, 'base64');
    total += data.length;
    if (data.length > MAX_FILE_BYTES || total > MAX_TOTAL_BYTES) throw new HubError(413, 'attachment too large (5 MB per file, 10 MB per message)');
    const name = safeName(item.name);
    const declared = item.mime_type ?? TYPES[extname(name).toLowerCase()] ?? 'application/octet-stream';
    // An "image" that is not one must not be handed to a model as an image.
    const image = sniffImage(data);
    return { name, mime_type: image ?? (declared.startsWith('image/') ? 'application/octet-stream' : declared), url: null, size: data.length, data };
  });
}

/** Client side: replaces {path} entries with their content. Only files below the allowed directories. */
export function inlinePaths(list, allowedDirs = [process.cwd()]) {
  const roots = allowedDirs.map((dir) => realpathSync(dir));
  return list?.map((item) => {
    if (!item.path) return item;
    const real = realpathSync(item.path);
    if (!roots.some((root) => real.startsWith(root.endsWith(sep) ? root : root + sep))) {
      throw new Error(`attachment path is outside the allowed directories (MUSE_NOTIFY_ATTACH_DIRS): ${item.path}`);
    }
    if (/(^|\/)(\.env[^/]*|\.ssh|\.gnupg|secret[^/]*|[^/]*\.(pem|key|token)|auth\.json|\.credentials\.json)(\/|$)/i.test(real)) {
      throw new Error(`attachment path looks like a credential file: ${item.path}`);
    }
    const stat = statSync(real);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) throw new Error(`not a file of at most 5 MB: ${item.path}`);
    return { name: item.name ?? basename(real), mime_type: item.mime_type, data: readFileSync(real).toString('base64') };
  });
}
