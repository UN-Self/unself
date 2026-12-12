// SPDX-License-Identifier: AGPL-3.0-only
/**
 * docs 模块构建：两件产物，随 npm 包发布。
 *
 * 1. dist/main.js —— node 入口全量 bundle（deps 全内联，含以文本打进来的迁移 SQL），
 *    安装后零运行时依赖；dev 脚本跑的也是它（tsx 加载不了 .sql 导入）。
 *
 * 清单只留在包根（manifest.json）：本脚本只校验，不产副本。
 *
 * 运行前提：`core/sdk/dist/` 已存在（@unself/sdk 的 exports 只指向 dist/）。本脚本不负责构建它——
 * 仓库根 `pnpm -r build` 按依赖顺序自动先建 SDK；`dev` 脚本也先建 SDK 再调本脚本；
 * 单独运行请先执行 `pnpm --filter @unself/sdk run build`。
 */
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { join } from 'node:path';

import { build } from 'esbuild';

const SPDX_BANNER = '// SPDX-License-Identifier: AGPL-3.0-only';
const HERE = fileURLToPath(new URL('..', import.meta.url));

// SDK 未构建时 esbuild 只会报「找不到 @unself/sdk/host」，不指向真正的原因——这里先拦一道。
if (!existsSync(join(HERE, '..', '..', '..', 'core', 'sdk', 'dist', 'host.js'))) {
  throw new Error(
    '@unself/sdk 尚未构建（core/sdk/dist 不存在）。先执行：pnpm --filter @unself/sdk run build',
  );
}

// ① node bin
await build({
  entryPoints: ['src/node.ts'],
  bundle: true,
  absWorkingDir: HERE,
  outfile: 'dist/main.js',
  format: 'esm',
  platform: 'node',
  target: 'es2022',
  // 迁移 SQL 以文本方式进产物（src/migrations.ts 的 import），两边入口共用同一份清单
  loader: { '.sql': 'text' },
  // ws 与 pg 保持 external：sdk/host 的两条运行时依赖（反连服务端 / 平台库适配器）真依赖它们，
  // bundle 进 ESM 产物会把 CJS 内建模块 require（events/zlib/net/tls/…）一起裹进来，
  // 纯 ESM 运行时直接炸（docs:0.2.1 容器实测：`Dynamic require of "events" is not supported`，
  // 首次 docker 部署才暴露）；external 后由安装方的 node_modules 解析（dependencies 已声明）。
  external: ['ws', 'pg'],
  legalComments: 'none',
  banner: { js: '#!/usr/bin/env node\n' + SPDX_BANNER },
  logLevel: 'warning',
});

// ② 清单校验（#426）：包根 manifest.json 是唯一真相位置，产物里不再有副本。
// 构建期过一遍 schema——坏清单打不出包，比运行时 fail-fast 更早。
// 校验走 @unself/sdk：它把 @unself/contracts 的 ModuleManifestSchema 原样导出，且是已构建的
// ESM 产物（本包 build 脚本先建 sdk），node 直接可载；contracts 源码是无扩展名相对导入的 TS，
// node 原生解析不了。
const { ModuleManifestSchema } = await import('@unself/sdk');
ModuleManifestSchema.parse(JSON.parse(readFileSync(join(HERE, 'manifest.json'), 'utf8')));

console.log('▣ docs 产物就绪：dist/main.js（manifest.json 已校验）');
