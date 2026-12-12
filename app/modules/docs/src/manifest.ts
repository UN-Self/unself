// SPDX-License-Identifier: AGPL-3.0-only
/**
 * docs 模块清单加载（#426）：包根 manifest.json → 契约对象，供 node 入口交给 startDialHome 自报。
 *
 * 单轨查找：清单只有包根 `manifest.json` 一份（#426）——仓库工作区与 npm tarball 同一条路径，
 * 构建脚本在构建期过 ModuleManifestSchema（坏清单打不出包），`files` 里已登记该文件。
 *
 * 契约对象过 ModuleManifestSchema.parse（fail-fast）：清单坏 = 模块起不来。自报通道
 * （POST /api/modules/connect-manifest）会把这份对象整份交给 core 校验，本地先 parse 一次
 * 把错误留在启动现场。
 */
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { ModuleManifestSchema, type ModuleManifest } from '@unself/contracts';

/** 包根（src/manifest.ts 与 dist/main.js 都是包内一级文件，一层 .. 即包根）。 */
function packageRoot(): string {
  return fileURLToPath(new URL('../', import.meta.url));
}

/**
 * 加载并校验模块清单；解析/校验失败抛错（启动现场 fail-fast）。
 * 文件缺失返回 null——调用方据此降级为「不报 manifest」，不阻塞只跑本地 HTTP 形态。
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
