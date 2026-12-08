import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import zlib from 'node:zlib';

const VERSION_RE = /^\d+\.\d+(?:\.\d+){0,2}$/;
const REQUIRED_FILES = ['manifest.json', 'background.js', 'sidepanel.html', 'sidepanel.js'];
const EXCLUDED_BASENAMES = new Set(['config.js', 'thumbs.db', 'desktop.ini']);

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) {
    c = CRC32_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function toDosDateTime(date) {
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date(Date.UTC(2025, 0, 1));
  const year = Math.min(2107, Math.max(1980, d.getUTCFullYear()));
  const month = d.getUTCMonth() + 1;
  const day = d.getUTCDate();
  const hours = d.getUTCHours();
  const minutes = d.getUTCMinutes();
  const seconds = Math.floor(d.getUTCSeconds() / 2);
  return {
    dosTime: ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f),
    dosDate: (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f),
  };
}

export function buildZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const raw = entry.data;
    const deflated = zlib.deflateRawSync(raw, { level: 9 });
    const useDeflate = deflated.length < raw.length;
    const payload = useDeflate ? deflated : raw;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(raw);
    const { dosTime, dosDate } = toDosDateTime(entry.mtime);
    const flags = 0x0800; // UTF-8 filename

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, payload);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(flags, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(raw.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + payload.length;
  }

  const centralSize = centralParts.reduce((sum, buf) => sum + buf.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

function shouldSkip(name) {
  if (name.startsWith('.')) return true;
  const lower = name.toLowerCase();
  if (EXCLUDED_BASENAMES.has(lower)) return true;
  if (lower.endsWith('.zip')) return true;
  return false;
}

function collectFiles(rootDir, currentDir = rootDir, acc = []) {
  const items = fs.readdirSync(currentDir, { withFileTypes: true });
  items.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  for (const item of items) {
    if (shouldSkip(item.name)) continue;
    const fullPath = path.join(currentDir, item.name);
    if (item.isDirectory()) {
      collectFiles(rootDir, fullPath, acc);
    } else if (item.isFile()) {
      const relPath = path.relative(rootDir, fullPath).split(path.sep).join('/');
      const stat = fs.statSync(fullPath);
      acc.push({
        name: relPath,
        data: fs.readFileSync(fullPath),
        mtime: stat.mtime,
      });
    }
  }
  return acc;
}

export function packExtension({
  extensionDir,
  outDir,
  assetName = 'iris-crm-extension.zip',
  publishedAt = new Date().toISOString(),
}) {
  const manifestPath = path.join(extensionDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`manifest.json not found in ${extensionDir}`);
  }

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const version = String(manifest.version || '').trim();
  if (!VERSION_RE.test(version)) {
    throw new Error(`Invalid extension version "${version}" in ${manifestPath}`);
  }

  const entries = collectFiles(extensionDir);
  const fileNames = new Set(entries.map((e) => e.name));
  for (const required of REQUIRED_FILES) {
    if (!fileNames.has(required)) {
      throw new Error(`Required extension file missing: ${required}`);
    }
  }

  const zipBuffer = buildZip(entries);
  const sha256 = crypto.createHash('sha256').update(zipBuffer).digest('hex');

  fs.mkdirSync(outDir, { recursive: true });
  const zipPath = path.join(outDir, assetName);
  const versionPath = path.join(outDir, 'version.json');

  fs.writeFileSync(zipPath, zipBuffer);
  const metadata = {
    version,
    asset: assetName,
    sha256,
    publishedAt,
  };
  fs.writeFileSync(versionPath, `${JSON.stringify(metadata, null, 2)}\n`, 'utf8');

  return {
    version,
    asset: assetName,
    sha256,
    zipPath,
    versionPath,
    files: entries.map((e) => e.name),
    size: zipBuffer.length,
  };
}

const isCli = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isCli) {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const extensionDir = path.join(repoRoot, 'extension');
  const outDir = path.resolve(process.argv[2] || path.join(repoRoot, 'dist'));
  const result = packExtension({ extensionDir, outDir });
  console.log(`Packed CRM -> IRIS v${result.version} (${result.files.length} files, ${result.size} bytes)`);
  console.log(`ZIP:     ${result.zipPath}`);
  console.log(`SHA-256: ${result.sha256}`);
  console.log(`Meta:    ${result.versionPath}`);
}
