// SPDX-License-Identifier: AGPL-3.0-only
/**
 * hello 模块清单加载（#349 U8 ③ / #426）：包根 manifest.json → 契约对象 → startDialHome({manifest})。
 *
 * 单轨查找：清单只有包根 `manifest.json` 一份（#426）。仓库工作区与 npm tarball 走同一条路径，
 * 构建脚本 build.mjs 在构建期过 ModuleManifestSchema（坏清单打不出包）；
 * `package.json` 的 `files` 含 `manifest.json`，那一条就是随包分发的那一份。
 *
 * 契约对象过 ModuleManifestSchema.parse（fail-fast）：清单坏 = 模块起不来比静默跑好
 * ——自报通道（POST /api/modules/connect-manifest）会把这份对象整份交给 core 校验，
 * 本地先 parse 一次把错误留在启动现场。
 */
import { readFile } from 'node:fs/promises';

import { ModuleManifestSchema, type ModuleManifest } from '@unself/contracts';

/** 包根（src/manifest.ts 与 dist/main.js 都是包内一级文件，一层 .. 即包根）。 */
function packageRoot(): string {
  // new URL('../', file://…/hello/src/manifest.ts) = file://…/hello/（相对解析把最后一段当文件名）
  return new URL('../', import.meta.url).pathname;
}

/**
 * 加载并校验模块清单；解析/校验失败抛错（启动现场 fail-fast）。
 * 文件缺失（如被裁剪的运行环境）返回 null——main.ts 据此降级为「不报 manifest」，
 * 不阻塞「只跑本地 HTTP」的零依赖自检形态。
 */
export async function loadModuleManifest(): Promise<ModuleManifest | null> {
  let text: string;
  try {
    text = await readFile(`${packageRoot()}manifest.json`, 'utf8');
  } catch {
    return null;
  }
  return ModuleManifestSchema.parse(JSON.parse(text) as unknown);
}
