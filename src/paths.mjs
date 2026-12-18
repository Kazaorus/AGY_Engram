import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_CONFIG = Object.freeze({
  softTokenWatermark: 160_000,
  hardTokenWatermark: 210_000,
  checkpointStepInterval: 45,
  tokenCliffMinPeak: 80_000,
  tokenCliffDropRatio: 0.7,
  tokenCliffMinDelta: 30_000,
  writeGateMaxDenies: 3,
  stopMaxNudges: 2,
  capsuleMaxChars: 10_500,
  coldStartMaxChars: 2_800,
  maxPinnedInvariants: 15,
});

export function getPointerFilePath(options = {}) {
  if (options.pointerFile) {
    return path.resolve(options.pointerFile);
  }
  const env = options.env || process.env;
  if (env.AGY_ENGRAM_POINTER_FILE && env.AGY_ENGRAM_POINTER_FILE.trim()) {
    return path.resolve(env.AGY_ENGRAM_POINTER_FILE.trim());
  }
  const homeDir = options.homeDir || os.homedir();
  return path.join(homeDir, '.gemini', 'cache', 'agy-engram-data-root.txt');
}

export function atomicWriteText(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const suffix = `${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`;
  const tempPath = `${filePath}.${suffix}.tmp`;
  fs.writeFileSync(tempPath, content, 'utf8');

  let lastErr = null;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      fs.renameSync(tempPath, filePath);
      return;
    } catch (err) {
      lastErr = err;
      if (err && (err.code === 'EPERM' || err.code === 'EACCES' || err.code === 'EBUSY')) {
        continue;
      }
      break;
    }
  }

  try {
    fs.writeFileSync(filePath, content, 'utf8');
  } finally {
    try {
      if (fs.existsSync(tempPath)) {
        fs.unlinkSync(tempPath);
      }
    } catch {
      // Ignore temp cleanup failure
    }
  }
  if (lastErr && !fs.existsSync(filePath)) {
    throw lastErr;
  }
}

export function atomicWriteJson(filePath, data) {
  atomicWriteText(filePath, `${JSON.stringify(data, null, 2)}\n`);
}

export function resolveDataRoot(options = {}) {
  const env = options.env || process.env;
  const homeDir = options.homeDir || os.homedir();

  if (env.AGY_ENGRAM_DATA_DIR && env.AGY_ENGRAM_DATA_DIR.trim()) {
    return path.resolve(env.AGY_ENGRAM_DATA_DIR.trim());
  }

  const pointerPath = getPointerFilePath({ ...options, env, homeDir });

  if (env.PLUGIN_DATA && env.PLUGIN_DATA.trim()) {
    const resolved = path.resolve(env.PLUGIN_DATA.trim());
    if (options.persistPointer !== false) {
      try {
        let existing = '';
        if (fs.existsSync(pointerPath)) {
          existing = fs.readFileSync(pointerPath, 'utf8').trim();
        }
        if (existing !== resolved) {
          atomicWriteText(pointerPath, `${resolved}\n`);
        }
      } catch {
        // Fail-open on pointer persistence errors
      }
    }
    return resolved;
  }

  try {
    if (fs.existsSync(pointerPath)) {
      const firstLine = fs.readFileSync(pointerPath, 'utf8').split(/\r?\n/, 1)[0]?.trim();
      if (firstLine) {
        return path.resolve(firstLine);
      }
    }
  } catch {
    // Fallback to default data root if pointer is unreadable
  }

  return path.join(homeDir, '.gemini', 'data', 'agy-engram');
}

export function canonicalizePath(targetPath) {
  const missingSegments = [];
  let current = path.resolve(targetPath);
  let resolved;

  while (true) {
    try {
      resolved = fs.realpathSync.native(current);
      break;
    } catch (err) {
      const parent = path.dirname(current);
      if (!['ENOENT', 'ENOTDIR'].includes(err?.code) || parent === current) {
        resolved = path.resolve(targetPath);
        break;
      }
      missingSegments.unshift(path.basename(current));
      current = parent;
    }
  }

  if (missingSegments.length > 0) {
    resolved = path.join(resolved, ...missingSegments);
  }

  let normalized = resolved.replace(/\\/g, '/');
  normalized = normalized.replace(/^([A-Z]):/, (_, drive) => `${drive.toLowerCase()}:`);
  if (normalized.length > 1 && !/^[a-z]:\/$/.test(normalized)) {
    normalized = normalized.replace(/\/+$/, '');
  }
  return normalized;
}

export function findWorkspaceRoot(startPath = process.cwd()) {
  let startDir = path.resolve(startPath || process.cwd());
  try {
    const stat = fs.statSync(startDir);
    if (!stat.isDirectory()) {
      startDir = path.dirname(startDir);
    }
  } catch {
    // Path may not exist yet; treat as directory
  }

  let current = startDir;
  while (true) {
    try {
      if (fs.existsSync(path.join(current, '.git'))) {
        return current;
      }
    } catch {
      break;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  return startDir;
}

export function getWorkspaceId(workspaceRoot) {
  const canonical = canonicalizePath(workspaceRoot);
  return crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}

export function resolveWorkspaceContext(workspacePath, options = {}) {
  const dataRoot = resolveDataRoot(options);
  const rawRoot = findWorkspaceRoot(workspacePath || process.cwd());
  const canonicalRoot = canonicalizePath(rawRoot);
  const workspaceId = getWorkspaceId(rawRoot);
  const workspaceDir = path.join(dataRoot, 'workspaces', workspaceId);

  return {
    dataRoot,
    rawRoot,
    canonicalRoot,
    workspaceId,
    workspaceDir,
    dbPath: path.join(workspaceDir, 'state.db'),
    relayLogsDir: path.join(workspaceDir, 'relay-logs'),
    configPath: path.join(dataRoot, 'config.json'),
    registryPath: path.join(dataRoot, 'registry.json'),
    cursorsDir: path.join(dataRoot, 'cursors'),
  };
}

export function loadConfig(options = {}) {
  const dataRoot = options.dataRoot || resolveDataRoot(options);
  const configPath = path.join(dataRoot, 'config.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { ...DEFAULT_CONFIG, ...parsed };
    }
  } catch {
    // Missing or malformed config uses defaults
  }
  return { ...DEFAULT_CONFIG };
}

export function readRegistry(options = {}) {
  const dataRoot = options.dataRoot || resolveDataRoot(options);
  const registryPath = path.join(dataRoot, 'registry.json');
  try {
    if (fs.existsSync(registryPath)) {
      const parsed = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed;
      }
    }
  } catch {
    // Ignore malformed registry
  }
  return {};
}

export function updateRegistry(context, extra = {}) {
  const registry = readRegistry({ dataRoot: context.dataRoot });
  const existing = registry[context.workspaceId] || {};
  registry[context.workspaceId] = {
    rootPath: context.canonicalRoot,
    lastSeenAt: new Date().toISOString(),
    gitBranch: extra.gitBranch !== undefined ? extra.gitBranch : (existing.gitBranch ?? null),
  };
  atomicWriteJson(context.registryPath, registry);
  return registry[context.workspaceId];
}
