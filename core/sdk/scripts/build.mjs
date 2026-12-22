// SPDX-License-Identifier: AGPL-3.0-only
/**
 * `@unself/sdk` 可发布产物构建（issue #283）。
 *
 * 一次构建产出这些文件（全部随包发布，`files: ["dist"]`）：
 *   dist/index.js          —— 包入口（ESM，`@unself/contracts` 与 zod 已内联，`jose` 保持 external）
 *   dist/client.js         —— 浏览器按需入口（`@unself/sdk/client`，contracts 内联，zod 留 external 由消费方树摇）
 *   dist/shell-origin.js   —— 壳 origin 解析（`@unself/sdk/shell-origin`，无依赖）
 *   dist/index.d.ts (+链)  —— 类型声明（自包含，不引用 `@unself/contracts`，见 contract-types.ts）
 *   dist/host.js           —— node 宿主入口（`@unself/sdk/host`，只 external `ws`）
 *   dist/sqlite-d1.js      —— sqlite D1 适配器（`@unself/sdk/host/sqlite`，无外部依赖）
 *   dist/pg-d1.js          —— PG D1 适配器（`@unself/sdk/host/pg`，external `pg`）
 *   dist/d1-migrations.js  —— 迁移记账（`@unself/sdk/host/migrations`，无外部依赖）
 *   dist/module-sdk.esm.js —— 浏览器侧 ESM 资产（平台注入；自包含，含 jose）
 *   dist/module-sdk.js     —— 浏览器侧 IIFE 资产（历史兼容，全局名 __unselfSDK）
 *
 * **单一真源**：浏览器侧资产只在**本脚本**构建一次；安装器装配（app/installer 与
 * 装配引擎 app/installer/src/engine 的 assemble）只从 `dist/` 复制，绝不再从源码构建（A5 同字节）。
 */
import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import { cp, mkdir, readFile, readdir, rename, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG = join(HERE, '..');
const ROOT = join(PKG, '..', '..');
const DIST = join(PKG, 'dist');
/**
 * 先生成到暂存目录，最后整体换名成 dist（#382）。
 *
 * 起因：`pnpm -r build` 里 hello / installer 的 build 会再跑一次本脚本，与同级包（如
 * app/modules/chat 的 `tsc --noEmit`）**并发**。原来一上来就 `rm -rf dist`，正好撞上
 * 对方解析 `@unself/sdk/host` 的窗口，CI 上表现为「找不到模块」。
 * 换名期间 dist 只有「旧的」和「新的」两种状态，没有「不存在」。
 */
const STAGING = join(PKG, `dist.staging-${process.pid}`);
const ENTRY = join(PKG, 'src', 'index.ts');

/** SPDX 横幅：esbuild 默认会剥掉源码里的 `// SPDX-...`（非 legal comment），显式补回。 */
const SPDX_BANNER = '// SPDX-License-Identifier: AGPL-3.0-only';

/** 全部产物共享的 esbuild 参数（固定 absWorkingDir，保证可复现字节）。 */
const common = {
  entryPoints: [ENTRY],
  bundle: true,
  absWorkingDir: PKG,
  legalComments: 'none',
  banner: { js: SPDX_BANNER },
  logLevel: 'warning',
};

async function main() {
  await rm(STAGING, { recursive: true, force: true });
  await mkdir(STAGING, { recursive: true });

  // 1. 包入口：契约（含 zod）内联，唯一外部运行期依赖 = jose。
  await build({
    ...common,
    outfile: join(STAGING, 'index.js'),
    format: 'esm',
    platform: 'neutral',
    target: 'es2022',
    external: ['jose'],
  });

  // 1.2 浏览器按需子路径：client 只带客户端与 contracts 的 theme/token，zod 保持 external，
  // 消费方 bundler（Rollup/Vite）能把 zod 树摇到实际用到的 schema（几十 KB，而非整包 300+KB）；
  // shell-origin 是几行纯函数，单独出包避免拉入任何东西。
  await build({
    ...common,
    entryPoints: [join(PKG, 'src', 'client.ts')],
    outfile: join(STAGING, 'client.js'),
    format: 'esm',
    platform: 'browser',
    target: 'es2020',
    external: ['jose', 'zod'],
  });
  await build({
    ...common,
    entryPoints: [join(PKG, 'src', 'shell-origin.ts')],
    outfile: join(STAGING, 'shell-origin.js'),
    format: 'esm',
    platform: 'browser',
    target: 'es2020',
  });

  // 1.5 node 宿主运行时（#110）：四个独立入口，**都不进**包入口/浏览器 bundle
  // （node:http / node:sqlite 内建只在 platform=node 下外部化）。四份同为发布产物，
  // 对应 `@unself/sdk/host` 与它的三个数据库子路径（host/sqlite、host/pg、host/migrations）。
  //
  // 为什么必须拆成四个（不能当一个 host 打包）：
  // - `pg` 是 CJS 包（自带可选原生 pg-native 分支），esbuild 无法对它做树摇：只要某个入口
  //   的依赖图碰到它，整包就被塞进产物。数据库三件套都挂在 host 上时，不用库的模块
  //   （hello、docs）引 `@unself/sdk/host` 也会被拖上一份 pg——体积白涨，还得声明依赖。
  // - 拆开后自己的依赖自己带：host 只要 `ws`，sqlite 与迁移是纯 node 内建（无外部依赖），
  //   pg 入口只给真用 PG 的模块。
  // `ws` 保持 external（#382 模块侧 DO 替身的 upgrade 桥接）：它是真运行期依赖，
  // 内联会把它的可选原生依赖（bufferutil / utf-8-validate）拖进产物。
  for (const [entry, outfile, external] of [
    ['src/host.ts', 'host.js', ['ws']],
    ['src/sqlite-d1.ts', 'sqlite-d1.js', []],
    ['src/pg-d1.ts', 'pg-d1.js', ['pg']],
    ['src/d1-migrations.ts', 'd1-migrations.js', []],
  ]) {
    await build({
      ...common,
      entryPoints: [entry],
      outfile: join(STAGING, outfile),
      format: 'esm',
      platform: 'node',
      target: 'es2022',
      external,
    });
  }

  // 2. 浏览器侧资产：完全自包含（含 jose）——平台注入时不依赖 npm 运行期。
  await build({
    ...common,
    outfile: join(STAGING, 'module-sdk.esm.js'),
    format: 'esm',
    platform: 'browser',
    target: 'es2020',
  });
  await build({
    ...common,
    outfile: join(STAGING, 'module-sdk.js'),
    format: 'iife',
    platform: 'browser',
    target: 'es2020',
    globalName: '__unselfSDK',
  });

  // 3. 类型声明：逐文件 emit（相对引用自包含）；contract-types 保证 d.ts 不泄漏 @unself/contracts。
  const require = createRequire(import.meta.url);
  const tsc = require.resolve('typescript/bin/tsc');
  const res = spawnSync(
    process.execPath,
    [tsc, '-p', join(PKG, 'tsconfig.build.json'), '--outDir', STAGING],
    {
      cwd: PKG,
      stdio: 'inherit',
    },
  );
  if (res.status !== 0) {
    throw new Error(`tsc 声明构建失败（退出码 ${res.status}）`);
  }

  // 3.5 发布面不变量（决策 #78 ① / issue #283 A1+A4）：产物里**不得**残留对 `@unself/contracts`
  // 的模块引用——第三方只需装 `@unself/sdk` 一个包，契约内容必须已内联（类型侧由 contract-types.ts 保证）。
  // 放在构建里当硬闸：一旦有人把契约包标成 external，构建当场失败，而不是等发版后第三方装不上。
  const CONTRACTS_IMPORT = /(?:from|import|require\()\s*['"]@unself\/contracts(?:\/[^'"]*)?['"]/;
  const emitted = (await readdir(STAGING)).filter((f) => /\.(?:js|d\.ts|ts)$/.test(f));
  for (const rel of emitted) {
    const text = await readFile(join(STAGING, rel), 'utf8');
    if (CONTRACTS_IMPORT.test(text)) {
      throw new Error(
        `产物 ${rel} 残留对 @unself/contracts 的引用（应已内联）：第三方只需装 @unself/sdk 一个包；` +
          `请检查 esbuild external 与 contract-types.ts 是否漏了导出`,
      );
    }
  }

  // 4. 许可证随包（AGPL 交付要求；dist 内随 files 发布）。
  for (const name of ['LICENSE', 'NOTICE']) {
    const from = join(ROOT, name);
    if (existsSync(from)) await cp(from, join(STAGING, name));
  }

  // 原子换名：先把旧 dist 挪开（一次 rename），再把暂存换上来（再一次 rename）。
  // 两次 rename 之间以外的时间，dist 都存在且可用。
  const retired = join(PKG, `dist.retired-${process.pid}`);
  await rm(retired, { recursive: true, force: true });
  if (existsSync(DIST)) await rename(DIST, retired);
  await rename(STAGING, DIST);
  await rm(retired, { recursive: true, force: true });

  console.log('▣ @unself/sdk 产物就绪：dist/');
}

await main();
