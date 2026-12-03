/* ==========================================================================
   desktop/sidecar-hot-hooks.mjs —— 音源边车热更新叠加层钩子
   --------------------------------------------------------------------------
   保留原文件 import.meta.url / __dirname / node_modules 解析路径不变，
   仅把源码读取透明重定向到 %APPDATA%/LIZI/plugins/hot-modules/services/*，
   使 Program Files 只读安装目录与 Android filesDir 均可零权限安全热更边车。
   ========================================================================== */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const BASE_DIR = process.env.LIZI_BASE_SERVICES_DIR ? path.resolve(process.env.LIZI_BASE_SERVICES_DIR) : '';
const HOT_DIR = process.env.LIZI_HOT_SERVICES_DIR ? path.resolve(process.env.LIZI_HOT_SERVICES_DIR) : '';

function isUnder(child, parent) {
  if (!child || !parent) return false;
  const rel = path.relative(parent, child);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function findHotFileForBase(absBasePath) {
  if (!BASE_DIR || !HOT_DIR) return null;
  if (!isUnder(absBasePath, BASE_DIR)) return null;
  const rel = path.relative(BASE_DIR, absBasePath);
  const parts = rel.split(path.sep);
  if (parts.includes('node_modules')) return null;
  if (!/\.(?:mjs|js|cjs)$/i.test(absBasePath)) return null;
  const hotPath = path.resolve(HOT_DIR, rel);
  if (!isUnder(hotPath, HOT_DIR)) return null;
  try {
    if (fs.statSync(hotPath).isFile()) return hotPath;
  } catch { /* ignore */ }
  return null;
}

export async function resolve(specifier, context, nextResolve) {
  try {
    return await nextResolve(specifier, context);
  } catch (err) {
    /* 若热更包新增了相对模块（原目录中不存在），允许映射到虚拟原路径并由 load() 从热更目录供给 */
    if (
      BASE_DIR && HOT_DIR &&
      context && context.parentURL && context.parentURL.startsWith('file:') &&
      (specifier.startsWith('./') || specifier.startsWith('../'))
    ) {
      try {
        const parentAbs = fileURLToPath(context.parentURL);
        if (isUnder(parentAbs, BASE_DIR)) {
          const virtualBase = path.resolve(path.dirname(parentAbs), specifier);
          if (findHotFileForBase(virtualBase)) {
            return { url: pathToFileURL(virtualBase).href, shortCircuit: true };
          }
        }
      } catch { /* fall through */ }
    }
    throw err;
  }
}

export async function load(url, context, nextLoad) {
  if (BASE_DIR && HOT_DIR && typeof url === 'string' && url.startsWith('file:')) {
    try {
      const absBase = fileURLToPath(url);
      const hotFile = findHotFileForBase(absBase);
      if (hotFile) {
        const source = fs.readFileSync(hotFile, 'utf8');
        const ext = path.extname(hotFile).toLowerCase();
        const format = ext === '.cjs' ? 'commonjs' : 'module';
        return { format, shortCircuit: true, source };
      }
    } catch { /* fall through to bundled copy */ }
  }
  return nextLoad(url, context);
}
