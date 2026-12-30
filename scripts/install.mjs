#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
export const DEFAULT_TARGET_DIR = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'agy-engram');

const STATIC_RUNTIME_FILES = [
  'package.json',
  'plugin.json',
  'assets/logo.svg',
  'hooks.json',
  'mcp_config.json',
  'rules/AGENTS.md',
  'skills/long-run-relay/SKILL.md',
  'scripts/agy-relay.mjs',
];

const EXPECTED_HOOK_EVENTS = [
  'SessionStart',
  'PreInvocation',
  'PreToolUse',
  'PostToolUse',
  'Stop',
];

function checkNodeVersion(versionStr = process.versions.node) {
  const parts = String(versionStr).split('.').map((n) => Number.parseInt(n, 10) || 0);
  const [major, minor] = parts;
  return major >= 24 || (major === 22 && minor >= 16);
}

function collectRuntimeFiles(sourceRoot) {
  const files = [...STATIC_RUNTIME_FILES];
  const srcDir = path.join(sourceRoot, 'src');
  if (!fs.existsSync(srcDir)) {
    throw new Error(`Missing src directory in ${sourceRoot}`);
  }
  const srcEntries = fs.readdirSync(srcDir)
    .filter((name) => name.endsWith('.mjs'))
    .sort();
  for (const entry of srcEntries) {
    files.push(`src/${entry}`);
  }
  return files;
}

export function verifyInstallation(dirPath) {
  const errors = [];
  const required = [...STATIC_RUNTIME_FILES];
  for (const rel of required) {
    const abs = path.join(dirPath, rel);
    if (!fs.existsSync(abs)) {
      errors.push(`Missing required file: ${rel}`);
    }
  }

  const srcDir = path.join(dirPath, 'src');
  const expectedSrc = [
    'paths.mjs',
    'store.mjs',
    'capsule.mjs',
    'transcript.mjs',
    'hook-entry.mjs',
    'mcp-server.mjs',
  ];
  for (const file of expectedSrc) {
    if (!fs.existsSync(path.join(srcDir, file))) {
      errors.push(`Missing runtime module: src/${file}`);
    }
  }

  const readJson = (rel) => {
    const abs = path.join(dirPath, rel);
    if (!fs.existsSync(abs)) return null;
    try {
      return JSON.parse(fs.readFileSync(abs, 'utf8'));
    } catch (err) {
      errors.push(`Invalid JSON in ${rel}: ${err.message}`);
      return null;
    }
  };

  const pkg = readJson('package.json');
  if (pkg && pkg.type !== 'module') {
    errors.push('package.json must set "type": "module".');
  }

  const plugin = readJson('plugin.json');
  if (plugin) {
    if (plugin.name !== 'agy-engram') {
      errors.push(`plugin.json name must be "agy-engram" (got: ${plugin.name})`);
    }
    if (plugin.displayName !== 'AGY Engram') {
      errors.push(`plugin.json displayName must be "AGY Engram" (got: ${plugin.displayName})`);
    }
    if (!plugin.logo || !fs.existsSync(path.join(dirPath, plugin.logo))) {
      errors.push(`plugin.json logo asset missing: ${plugin.logo || '(unset)'}`);
    }
  }

  const hooks = readJson('hooks.json');
  if (hooks) {
    const hookMap = hooks['agy-engram'];
    for (const ev of EXPECTED_HOOK_EVENTS) {
      if (!hookMap || !Array.isArray(hookMap[ev]) || hookMap[ev].length === 0) {
        errors.push(`hooks.json missing event registration for ${ev}`);
      }
    }
  }

  const mcp = readJson('mcp_config.json');
  if (mcp) {
    if (!mcp.mcpServers || !mcp.mcpServers.engram) {
      errors.push('mcp_config.json missing mcpServers.engram registration.');
    }
  }

  const rulesPath = path.join(dirPath, 'rules', 'AGENTS.md');
  if (fs.existsSync(rulesPath)) {
    const size = Buffer.byteLength(fs.readFileSync(rulesPath, 'utf8'), 'utf8');
    if (size >= 1536) {
      errors.push(`rules/AGENTS.md exceeds 1.5 KB budget (${size} bytes).`);
    }
  }

  return {
    ok: errors.length === 0,
    errors,
  };
}

export function installPlugin(options = {}) {
  const sourceRoot = path.resolve(options.sourceRoot || REPO_ROOT);
  const targetDir = path.resolve(options.targetDir || DEFAULT_TARGET_DIR);
  const dryRun = Boolean(options.dryRun);

  if (!checkNodeVersion()) {
    throw new Error(`Node.js ^22.16.0 or >=24.0.0 is required (current: ${process.versions.node}).`);
  }

  const { DatabaseSync } = process.getBuiltinModule('node:sqlite') || {};
  if (!DatabaseSync) throw new Error('node:sqlite is required.');
  const probe = new DatabaseSync(':memory:');
  try {
    probe.exec('CREATE VIRTUAL TABLE probe USING fts5(body)');
  } finally {
    probe.close();
  }
  const sourceCheck = verifyInstallation(sourceRoot);
  if (!sourceCheck.ok) {
    throw new Error(`Source repository validation failed:\n- ${sourceCheck.errors.join('\n- ')}`);
  }

  const files = collectRuntimeFiles(sourceRoot);
  const plannedCopies = [];
  const removedStale = [];

  for (const rel of files) {
    const srcPath = path.join(sourceRoot, rel);
    const destPath = path.join(targetDir, rel);
    plannedCopies.push({ rel, srcPath, destPath });
  }

  const targetSrcDir = path.join(targetDir, 'src');
  const expectedSrcSet = new Set(
    files.filter((f) => f.startsWith('src/')).map((f) => path.basename(f))
  );
  if (fs.existsSync(targetSrcDir)) {
    for (const name of fs.readdirSync(targetSrcDir)) {
      if (name.endsWith('.mjs') && !expectedSrcSet.has(name)) {
        removedStale.push(`src/${name}`);
      }
    }
  }

  if (!dryRun) {
    for (const item of plannedCopies) {
      fs.mkdirSync(path.dirname(item.destPath), { recursive: true });
      fs.copyFileSync(item.srcPath, item.destPath);
    }
    for (const staleRel of removedStale) {
      const staleAbs = path.join(targetDir, staleRel);
      if (fs.existsSync(staleAbs)) {
        fs.unlinkSync(staleAbs);
      }
    }

    const postCheck = verifyInstallation(targetDir);
    if (!postCheck.ok) {
      throw new Error(`Installed plugin verification failed:\n- ${postCheck.errors.join('\n- ')}`);
    }
  }

  return {
    sourceRoot,
    targetDir,
    dryRun,
    copiedFiles: plannedCopies.map((p) => p.rel),
    removedStale,
    nodeVersion: process.versions.node,
  };
}

function parseArgs(argv) {
  const opts = {
    targetDir: DEFAULT_TARGET_DIR,
    dryRun: false,
    verifyOnly: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--target') {
      if (i + 1 >= argv.length) throw new Error('Missing value for --target');
      opts.targetDir = path.resolve(argv[i + 1]);
      i += 1;
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--verify' || arg === '--check') {
      opts.verifyOnly = true;
    } else if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function printHelp(stream = process.stdout) {
  stream.write(
`AGY Engram Global Plugin Installer

Usage:
  node scripts/install.mjs [options]

Options:
  --target <dir>   Install/verify target directory (default: ${DEFAULT_TARGET_DIR})
  --dry-run        Preview files that would be synced without writing to disk
  --verify         Verify an existing installation without modifying files
  -h, --help       Show this help text
`
  );
}

function isExecutedDirectly() {
  if (!process.argv[1]) return false;
  return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
}

if (isExecutedDirectly()) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
      printHelp(process.stdout);
      process.exit(0);
    }

    if (opts.verifyOnly) {
      const result = verifyInstallation(opts.targetDir);
      if (result.ok) {
        process.stdout.write(`[INSTALL] Verified OK: ${opts.targetDir}\n`);
        process.exit(0);
      } else {
        process.stderr.write(`[INSTALL] Verification failed for ${opts.targetDir}:\n- ${result.errors.join('\n- ')}\n`);
        process.exit(1);
      }
    }

    const res = installPlugin({
      targetDir: opts.targetDir,
      dryRun: opts.dryRun,
    });

    const prefix = res.dryRun ? '[INSTALL][DRY-RUN]' : '[INSTALL]';
    process.stdout.write(
      `${prefix} AGY Engram synced to ${res.targetDir}\n` +
      `${prefix} Node.js: v${res.nodeVersion}\n` +
      `${prefix} Files (${res.copiedFiles.length}): ${res.copiedFiles.join(', ')}\n`
    );
    if (res.removedStale.length > 0) {
      process.stdout.write(`${prefix} Removed stale files: ${res.removedStale.join(', ')}\n`);
    }
    if (!res.dryRun) {
      process.stdout.write(
        '[INSTALL] Complete. Restart Antigravity or restart the Engram MCP server. A new chat alone can reuse the previous server.\n'
      );
    }
  } catch (err) {
    process.stderr.write(`[INSTALL][ERROR] ${err.message}\n`);
    process.exit(1);
  }
}
