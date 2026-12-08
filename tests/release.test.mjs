import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { packExtension } from '../scripts/pack-extension.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXT_DIR = path.join(REPO_ROOT, 'extension');

// Minimal spec parser for PKZIP central directory + local headers to verify zip integrity in pure Node.
function readZipEntries(zipBuffer) {
  let eocdOffset = -1;
  for (let i = zipBuffer.length - 22; i >= Math.max(0, zipBuffer.length - 65557); i--) {
    if (zipBuffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  assert.ok(eocdOffset >= 0, 'EOCD signature missing');

  const totalEntries = zipBuffer.readUInt16LE(eocdOffset + 10);
  const cdOffset = zipBuffer.readUInt32LE(eocdOffset + 16);
  const out = new Map();
  let cursor = cdOffset;

  for (let i = 0; i < totalEntries; i++) {
    assert.equal(zipBuffer.readUInt32LE(cursor), 0x02014b50, 'Central header signature');
    const method = zipBuffer.readUInt16LE(cursor + 10);
    const compSize = zipBuffer.readUInt32LE(cursor + 20);
    const uncompSize = zipBuffer.readUInt32LE(cursor + 24);
    const nameLen = zipBuffer.readUInt16LE(cursor + 28);
    const extraLen = zipBuffer.readUInt16LE(cursor + 30);
    const commentLen = zipBuffer.readUInt16LE(cursor + 32);
    const localOffset = zipBuffer.readUInt32LE(cursor + 42);
    const name = zipBuffer.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    cursor += 46 + nameLen + extraLen + commentLen;

    assert.equal(zipBuffer.readUInt32LE(localOffset), 0x04034b50, `Local header signature for ${name}`);
    const localNameLen = zipBuffer.readUInt16LE(localOffset + 26);
    const localExtraLen = zipBuffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const payload = zipBuffer.subarray(dataStart, dataStart + compSize);
    const content = method === 8 ? zlib.inflateRawSync(payload) : Buffer.from(payload);
    assert.equal(content.length, uncompSize, `Uncompressed size matches for ${name}`);
    out.set(name, content);
  }
  return out;
}

test('packExtension builds a valid ZIP matching every extension file and accurate version.json', () => {
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'iris-crm-pack-'));
  try {
    const result = packExtension({ extensionDir: EXT_DIR, outDir: tmpOut });
    const manifest = JSON.parse(fs.readFileSync(path.join(EXT_DIR, 'manifest.json'), 'utf8'));

    assert.equal(result.version, manifest.version);
    assert.equal(result.asset, 'iris-crm-extension.zip');
    assert.match(result.sha256, /^[0-9a-f]{64}$/);

    const zipBytes = fs.readFileSync(result.zipPath);
    const actualSha = crypto.createHash('sha256').update(zipBytes).digest('hex');
    assert.equal(actualSha, result.sha256);

    const versionMeta = JSON.parse(fs.readFileSync(result.versionPath, 'utf8'));
    assert.equal(versionMeta.version, manifest.version);
    assert.equal(versionMeta.asset, 'iris-crm-extension.zip');
    assert.equal(versionMeta.sha256, result.sha256);

    const entries = readZipEntries(zipBytes);
    assert.ok(entries.has('manifest.json'));
    assert.ok(entries.has('background.js'));
    assert.ok(entries.has('sidepanel.html'));
    assert.ok(entries.has('sidepanel.js'));
    assert.ok(entries.has('vendor/supabase.js'));
    assert.ok(!entries.has('config.js'), 'config.js must never be packed');

    for (const [relPath, buf] of entries) {
      assert.ok(!relPath.includes('\\'), `ZIP entry must use forward slashes: ${relPath}`);
      const original = fs.readFileSync(path.join(EXT_DIR, relPath));
      assert.deepEqual(buf, original, `Byte-for-byte match for ${relPath}`);
    }
  } finally {
    fs.rmSync(tmpOut, { recursive: true, force: true });
  }
});

test('packExtension excludes config.js, dotfiles, Thumbs.db, and nested zip files', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'iris-crm-ext-'));
  const fakeExt = path.join(tmpDir, 'extension');
  const fakeOut = path.join(tmpDir, 'out');
  try {
    fs.cpSync(EXT_DIR, fakeExt, { recursive: true });
    fs.writeFileSync(path.join(fakeExt, 'config.js'), 'self.CRM_CONFIG = { supabaseUrl: "secret" };\n');
    fs.writeFileSync(path.join(fakeExt, '.DS_Store'), 'junk');
    fs.writeFileSync(path.join(fakeExt, 'Thumbs.db'), 'junk');
    fs.writeFileSync(path.join(fakeExt, 'old.zip'), 'junk');

    const result = packExtension({ extensionDir: fakeExt, outDir: fakeOut });
    const entries = readZipEntries(fs.readFileSync(result.zipPath));

    assert.ok(!entries.has('config.js'));
    assert.ok(!entries.has('.DS_Store'));
    assert.ok(!entries.has('Thumbs.db'));
    assert.ok(!entries.has('old.zip'));
    assert.ok(entries.has('manifest.json'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Windows installer and updater scripts are pure ASCII with CRLF and preserve config.js', () => {
  const winDir = path.join(REPO_ROOT, 'scripts', 'windows');
  for (const name of ['install-iris-crm.cmd', 'uninstall-iris-crm.cmd', 'update-iris-crm.ps1']) {
    const raw = fs.readFileSync(path.join(winDir, name), 'utf8');
    assert.equal(/[^\x09\x0a\x0d\x20-\x7e]/.test(raw), false, `${name} must be pure ASCII for Windows PowerShell 5.1 / cmd.exe`);
    assert.equal(/(?<!\r)\n/.test(raw), false, `${name} must use CRLF line endings`);
  }

  const ps1 = fs.readFileSync(path.join(winDir, 'update-iris-crm.ps1'), 'utf8');
  assert.match(ps1, /ihorvasyliev-gh\/IRIS-CRM/);
  assert.match(ps1, /version\.json/);
  assert.match(ps1, /SHA256/);
  assert.match(ps1, /\$rel -ieq 'config\.js'/);
  assert.match(ps1, /\$rel -ieq 'manifest\.json'/);
  assert.match(ps1, /run-update-silent\.js/);
  assert.match(ps1, /wscript\.exe/);
  assert.match(ps1, /\/\/B \/\/Nologo \/\/E:JScript/);
  assert.match(ps1, /shell\.Run\(cmd, 0, true\)/);
  assert.match(ps1, /AddHours\(1\)/);

  // Extract the generated JScript launcher lines and verify valid JavaScript syntax.
  const jsBlockMatch = ps1.match(/\$silentJs = @\(\r\n([\s\S]*?)\r\n\s*\) -join/);
  assert.ok(jsBlockMatch, 'silent JScript template block must exist');
  const jsSource = jsBlockMatch[1]
    .split('\r\n')
    .map((line) => line.trim().replace(/^'/, '').replace(/',?$/, '').replace(/''/g, "'"))
    .join('\n');
  assert.doesNotThrow(() => new Function(jsSource), 'generated run-update-silent.js must be valid JS');
  assert.match(jsSource, /var cmd = '"' \+ psExe \+ '" -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "' \+ ps1 \+ '" -Quiet';/);

  const installCmd = fs.readFileSync(path.join(winDir, 'install-iris-crm.cmd'), 'utf8');
  assert.match(installCmd, /\$env:UPDATER_PS1/, 'avoid single-quoted path interpolation for usernames with apostrophes');
  assert.match(installCmd, /if "%SCRIPT_DIR:~-1%"=="\\"/, 'strip trailing backslash from %~dp0');
});

test('GitHub Actions workflow runs npm test and publishes release assets', () => {
  const workflow = fs.readFileSync(
    path.join(REPO_ROOT, '.github', 'workflows', 'release-extension.yml'),
    'utf8',
  );
  assert.match(workflow, /npm test/);
  assert.match(workflow, /node scripts\/pack-extension\.mjs dist/);
  assert.match(workflow, /dist\/iris-crm-extension\.zip/);
  assert.match(workflow, /dist\/version\.json/);
  assert.match(workflow, /scripts\/windows\/install-iris-crm\.cmd/);
  assert.match(workflow, /scripts\/windows\/update-iris-crm\.ps1/);
});
