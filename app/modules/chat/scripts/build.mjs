// SPDX-License-Identifier: AGPL-3.0-only
/** Chat 发布产物：Node 宿主入口、Worker 入口和 manifest 快照（对齐 calendar 的产物形态）。
 *
 * bundle 剥注释是打包常态：上游许可信息在源文件（逐字节搬运，SPDX 头齐全）与仓库
 * MIGRATION-NOTES.md 里；bundle 顶部横幅一行带过。随包分发 bundled 依赖的许可文本
 * （licenses/ → dist/licenses/，对齐 calendar）。
 *
 * worker.js 是 CF 装配形态的自包含单文件：安装器对 npm 来源**只认预构建**（决策 #58/#60，
 * 重打包会改变字节），所以本产物取代原先「发布 191 个散文件、装配时现场打包」的形态。 */
import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

import { build } from 'esbuild';

const SPDX_BANNER =
  '// SPDX-License-Identifier: AGPL-3.0-only · 含 aozorae/Edgechat 衍生代码（GPL-3.0-only），逐文件出处见仓库 MIGRATION-NOTES.md';
const HERE = fileURLToPath(new URL('..', import.meta.url));

// SDK 未构建时 esbuild 只会报「找不到 @unself/sdk/host」，不指向真正的原因——这里先拦一道。
if (!existsSync(join(HERE, '..', '..', '..', 'core', 'sdk', 'dist', 'host.js'))) {
  throw new Error(
    '@unself/sdk 尚未构建（core/sdk/dist 不存在）。先执行：pnpm --filter @unself/sdk run build',
  );
}

// ① node bin：发布形态的宿主入口（Docker/npm 全走它）。
// worker 业务代码（含三个 DO 类）随入口一起 bundle；ws 与 pg 保持 external：sdk/host 的两条
// 运行时依赖（反连服务端 / 平台库适配器）真依赖它们，bundle 进 ESM 产物会把 CJS 内建模块
// require（events/zlib/net/tls/…）一起裹进来，纯 ESM 运行时直接炸；external 后由安装方的
// node_modules 解析（dependencies 已声明）。
await build({
  entryPoints: ['src/main.ts'],
  bundle: true,
  absWorkingDir: HERE,
  outfile: 'dist/main.js',
  format: 'esm',
  platform: 'node',
  target: 'es2022',
  external: ['ws', 'pg'],
  legalComments: 'none',
  banner: { js: '#!/usr/bin/env node\n' + SPDX_BANNER },
  logLevel: 'warning',
});
chmodSync(join(HERE, 'dist', 'main.js'), 0o755);

// ② worker 入口：CF 装配形态（安装器对 npm 包只认这份预构建单文件，决策 #58/#60）。
// neutral 平台忽略 main 字段：显式给 mainFields 才能解析只有 main/module 的包。
await build({
  entryPoints: ['worker/src/index.js'],
  bundle: true,
  absWorkingDir: HERE,
  outfile: 'dist/worker.js',
  format: 'esm',
  platform: 'neutral',
  mainFields: ['module', 'main'],
  target: 'es2022',
  legalComments: 'none',
  banner: { js: SPDX_BANNER },
  logLevel: 'warning',
});

// ③ 许可证随包：hono（bundled）、ws / pg（external 依赖）的许可文本拷进 dist 随包分发。
mkdirSync(join(HERE, 'dist', 'licenses'), { recursive: true });
cpSync(join(HERE, 'licenses'), join(HERE, 'dist', 'licenses'), { recursive: true });

// ④ manifest 副本。@unself/contracts 的入口是无扩展名相对导入，node 原生解析不了，
// 经 tsx 加载（Windows 上不能直接 spawn .mjs，须经 node 执行）。
const require = createRequire(import.meta.url);
const manifestStep = [
  require.resolve('tsx/cli'),
  '--eval',
  [
    "import { readFileSync, writeFileSync } from 'node:fs';",
    "import { ModuleManifestSchema, manifestFromYamlText } from '@unself/contracts';",
    "const manifest = ModuleManifestSchema.parse(manifestFromYamlText(readFileSync('manifest.yaml', 'utf8')));",
    "writeFileSync('dist/manifest.json', JSON.stringify(manifest, null, 2) + '\\n');",
    "console.log('▣ dist/manifest.json 就绪（manifest.yaml 副本，schema 已校验）');",
  ].join('\n'),
];
try {
  execFileSync(process.execPath, manifestStep, { cwd: HERE, stdio: 'inherit' });
} catch (error) {
  // execFileSync 的错误对象不带子进程输出（已走 inherit 打到终端）；只补一句定位再抛。
  console.error('manifest.json 生成失败：见上方 tsx 输出（清单没过 ModuleManifestSchema）');
  throw error;
}

console.log('▣ chat 产物就绪：dist/main.js、dist/worker.js、dist/manifest.json、dist/licenses/');
