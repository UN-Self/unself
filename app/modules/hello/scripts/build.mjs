// SPDX-License-Identifier: AGPL-3.0-only
/**
 * hello 发布产物构建（#110/#111 模块「样子」）：一个 npm 包，两种已打包产物——
 *
 * 1. dist/main.js   node 入口（bin `unself-hello`）：main.ts 全量 bundle（deps 内联，
 *    唯独 ws 保持 external、走 dependencies 解析），shebang + SPDX，npm -g / docker CMD 直接执行。
 * 2. worker.js      CF 装配入口：src/index.ts 全量 bundle。装配引擎吃**包内 worker.js**
 *    （#58「远端一律已打包」，runtime-install 直接解包上传，包内脚本零执行）。
 *
 * deps 声明里不含私有包（@unself/contracts 是 workspace 内部包、对外不发，#76）——
 * 发布包的 dependencies 必须能从公共 registry 解析：能内联的都内联，不能内联的
 * （ws，见下方 external 说明）声明进 dependencies 由安装方解析。
 *
 * 清单只留在包根（manifest.json）：本脚本只校验，不产副本。
 */
import { build } from 'esbuild';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SPDX_BANNER = '// SPDX-License-Identifier: AGPL-3.0-only';
// fileURLToPath：Windows 上 .pathname 是 "/D:/..."，esbuild 不认
const HERE = fileURLToPath(new URL('..', import.meta.url));

// ① node bin
await build({
  entryPoints: ['src/main.ts'],
  bundle: true,
  absWorkingDir: HERE,
  outfile: 'dist/main.js',
  format: 'esm',
  platform: 'node',
  target: 'es2022',
  // ws 保持 external：sdk/host 的反连服务端真依赖它，bundle 进 ESM 产物会把 CJS
  // 内建模块 require（events/zlib/…）一起裹进来，纯 ESM 运行时直接炸；
  // external 后由安装方的 node_modules 解析（package.json dependencies 已声明）。
  external: ['ws'],
  legalComments: 'none',
  banner: { js: '#!/usr/bin/env node\n' + SPDX_BANNER },
  logLevel: 'warning',
});

// ② CF worker 入口：装配引擎/运行时装配吃**包根 worker.js**（#58 已打包形态的既定路径）。
// 产物落 dist/（git 不收构建产物），prepack 复制到包根随 tarball 发布。
await build({
  entryPoints: ['src/index.ts'],
  bundle: true,
  absWorkingDir: HERE,
  outfile: 'dist/worker.js',
  format: 'esm',
  platform: 'neutral',
  target: 'es2022',
  legalComments: 'none',
  banner: { js: SPDX_BANNER },
  logLevel: 'warning',
});

// ③ 清单校验（#426）：包根 manifest.json 是唯一真相位置，产物里不再有副本。
// 构建期过一遍 schema——坏清单打不出包，比运行时 fail-fast 更早。
// 校验走 @unself/sdk：它把 @unself/contracts 的 ModuleManifestSchema 原样导出，且是已构建的
// ESM 产物（本包 build 脚本先建 sdk），node 直接可载；contracts 源码是无扩展名相对导入的 TS，
// node 原生解析不了。
const { ModuleManifestSchema } = await import('@unself/sdk');
ModuleManifestSchema.parse(JSON.parse(readFileSync(join(HERE, 'manifest.json'), 'utf8')));

console.log('▣ hello 产物就绪：dist/main.js（bin）+ dist/worker.js（CF 装配入口），清单 manifest.json 已校验');
