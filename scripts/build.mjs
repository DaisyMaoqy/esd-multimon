// 零依赖构建：把 src/ 下的分文件源码装配成 out/ 下的运行时文件。
// - HTML：递归内联 <!-- @include 路径 --> 片段
// - CSS ：解析 @import 合并成单个 app.css
// - JS  ：按依赖顺序拼接成单个 app.js（经典脚本共享作用域，必须同一文件）
// - float/audio：直接复制
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = path.join(root, 'src');
const outDir = path.join(root, 'out');
const watch = process.argv.includes('--watch');

// JS 拼接顺序：state 提供全局状态/工具；各 feature 顶层绑定 DOM 事件；app 入口最后初始化
const JS_ORDER = [
  'js/core/state.js',
  'js/features/config.js',
  'js/features/table.js',
  'js/features/buzzer.js',
  'js/features/gauge.js',
  'js/features/chart.js',
  'js/features/data.js',
  'js/features/tabs.js',
  'js/app.js',
];

const INCLUDE_RE = /<!--\s*@include\s+([^\s]+)\s*-->/g;
const IMPORT_RE = /@import\s+["']([^"']+)["']\s*;/g;

function renderHtml(file) {
  const html = fs.readFileSync(file, 'utf8');
  return html.replace(INCLUDE_RE, (_, rel) =>
    renderHtml(path.resolve(path.dirname(file), rel))
  );
}

function renderCss(file) {
  const css = fs.readFileSync(file, 'utf8');
  return css.replace(IMPORT_RE, (_, rel) =>
    renderCss(path.resolve(path.dirname(file), rel))
  );
}

function build() {
  fs.mkdirSync(outDir, { recursive: true });

  // 1) 主页面：内联视图片段 → out/index.html
  fs.writeFileSync(
    path.join(outDir, 'index.html'),
    renderHtml(path.join(src, 'index.html')),
    'utf8'
  );

  // 2) 样式：合并 @import → out/app.css
  fs.writeFileSync(
    path.join(outDir, 'app.css'),
    renderCss(path.join(src, 'css', 'app.css')),
    'utf8'
  );

  // 3) 脚本：按依赖顺序拼接 → out/app.js
  const js = JS_ORDER.map((rel) => {
    const body = fs.readFileSync(path.join(src, rel), 'utf8').trimEnd();
    return `/* ===== ${rel} ===== */\n${body}`;
  }).join('\n\n');
  fs.writeFileSync(path.join(outDir, 'app.js'), js + '\n', 'utf8');

  // 4) 悬浮球三件套 + 音频
  for (const f of ['float.html', 'float.css', 'float.js']) {
    fs.copyFileSync(path.join(src, 'float', f), path.join(outDir, f));
  }
  fs.cpSync(path.join(src, 'audio'), path.join(outDir, 'audio'), { recursive: true });

  console.log('[build] 完成 → out/index.html, app.css, app.js, float.*, audio/');
}

function watchBuild() {
  let timer = null;
  fs.watch(src, { recursive: true }, () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      try { build(); } catch (e) { console.error('[build] 失败', e); }
    }, 100);
  });
  console.log('[build] 监听中：修改 src/ 后自动重建 → out/');
}

build();
if (watch) watchBuild();
