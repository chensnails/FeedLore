/**
 * CSS 分片构建：把 src/styles/ 下按关注点拆分的分片，按固定顺序聚合成
 * src/style.css 与 src/hig.css，供 Vite / 首屏骨架插件 / UI 守卫读取。
 *
 * 为什么聚合产物必须字节级等于历史单文件：
 *  - vite.config.ts 的 inlineCriticalShell 从 style.css 正则抽取首屏骨架；
 *  - apps/web/tests/ui/ui-regression.cjs 有 73 项守卫直接匹配 CSS 字面文本，
 *    其中若干项锚定精确缩进（如 /^ {2}--tabbar-h: 48px;$/m）；
 *  - style.css 自述「断点按功能就近分散，收成一段会改变层叠结果（实测 181 处偏差）」，
 *    因此分片只能按原物理顺序切片，不允许按组件重排。
 *
 * 登录页 login.css 的主题层同样由本脚本生成：它此前手工镜像主站 :root / dark /
 * github 三套变量，主站一改就漂移。现在只从主站主题源与 HIG 令牌源抽取共用令牌，
 * 写进 login.css 的 GENERATED 标记块；登录页专有派生值仍留在标记块之外。
 *
 * 用法：
 *   node scripts/build-css.mjs               # 从分片聚合生成单文件（含登录页令牌）
 *   node scripts/build-css.mjs --check       # CI：校验聚合结果与提交的单文件一致
 *   node scripts/build-css.mjs --bootstrap   # 校验全部分片的 @slice 标记（见下）
 *
 * 分片顺序此前按「起始/结束行号」记录，插一行就要重编号后面所有分片。
 * 现在改为每个分片首行的 @slice 标记锚点：聚合时跳过标记行并校验
 * 文件名，行号不再参与任何流程，插行也不会打乱切片。输出字节与切换前一致。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const WEB = path.resolve(import.meta.dirname, '../apps/web');
const SRC = path.join(WEB, 'src');
const STYLES = path.join(SRC, 'styles');
const LOGIN_CSS = path.join(SRC, 'login.css');
const LOGIN_BEGIN = '/* ==== LOGIN_TOKENS:GENERATED:START ====';
const LOGIN_END = '/* ==== LOGIN_TOKENS:GENERATED:END ==== */';

/**
 * 分片清单：按拼接顺序排列的文件名。
 * 每个分片首行必须是 @slice 标记注释，聚合时跳过标记行；
 * 文件名既是锚点也是身份校验，不再需要起始/结束行号。
 */
const PLANS = {
  'style.css': {
    dir: 'style',
    parts: [
      '01-shell-theme.css',
      '02-controls.css',
      '03-cards-list.css',
      '04-settings.css',
      '05-ai-explore.css',
      '06-reader.css',
      '07-responsive.css',
      '08-overlays.css',
      '09-shell-components.css',
      '10-mobile.css',
    ],
  },
  'hig.css': {
    dir: 'hig',
    parts: [
      '01-tokens.css',
      '02-base.css',
      '03-controls.css',
      '04-content.css',
      '05-nav.css',
      '06-overlays.css',
      '07-feedback.css',
      '08-motion-a11y.css',
      '09-settings.css',
    ],
  },
};

/** 读取为「纯内容行」数组：统一 LF、去掉末尾换行后 split。 */
function contentLines(file) {
  return readFileSync(file, 'utf8').replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
}

/** 标记行格式：首行是 @slice 加文件名的块注释，末尾可有空白。 */
const SLICE_RE = /^\/\*\s*@slice\s+(.+?)\s*\*\/$/;

/**
 * 读一个分片：校验首行标记的文件名与清单一致，返回不含标记行的内容行。
 * 标记不匹配时立刻报错，避免分片挪位 / 漏行后静默产出错误 CSS。
 */
function readSlice(file, name) {
  const lines = contentLines(file);
  const m = lines[0]?.match(SLICE_RE);
  if (!m) throw new Error(name + ' 首行缺 @slice 标记');
  if (m[1] !== name) throw new Error(`${name} 的 @slice 标记写成 ${m[1]}，请核对分片顺序`);
  return lines.slice(1);
}

/**
 * 聚合输出统一 LF，末尾保留一个换行。
 *
 * 仓库里 style.css / hig.css 的 blob 是 LF（git 以 LF 存）；本地 Windows 因
 * core.autocrlf=true 在 checkout 时转成 CRLF，CI 的 Linux runner 则是 LF 原样。
 * 因此比较必须行尾无关（见 normalize），输出用 LF 与 blob 对齐，避免跨平台漂移。
 */
function serialize(lines) {
  return `${lines.join('\n')}\n`;
}

/** 行尾无关比较：把 CRLF 归一成 LF。 */
function normalize(s) {
  return s.replace(/\r\n/g, '\n');
}

/**
 * 从 CSS 源里按选择器抽取声明行（只在顶层块内取，跳过注释）。
 * 返回 Map<selector, Map<property, value>>，属性保留首次出现值。
 */
function extractDeclarations(file) {
  const css = normalize(readFileSync(file, 'utf8'));
  const result = new Map();
  const re = /^([^\s@/][^{\n]*)\{([^}]*)\}/gm;
  for (const m of css.matchAll(re)) {
    const selector = m[1].trim().replace(/\s+/g, ' ');
    // 只取主题相关块；a:hover / input:focus 之类不参与令牌抽取
    if (!/^(:root|html\[data-(theme|font-size)=)/.test(selector)) continue;
    const decls = new Map();
    for (const d of m[2].matchAll(/^\s*([a-z0-9-]+)\s*:\s*([^;]+);/gm)) {
      if (!decls.has(d[1])) decls.set(d[1], d[2].trim());
    }
    if (!result.has(selector)) result.set(selector, decls);
  }
  return result;
}

/** 按白名单输出一组声明，保持主站源里的顺序与值。 */
function pickDecls(decls, names, indent = '  ') {
  const lines = [];
  for (const name of names) {
    if (decls.has(name)) lines.push(`${indent}${name}: ${decls.get(name)};`);
  }
  return lines;
}

/**
 * 生成登录页主题令牌块：只取共用令牌，别名与登录专有派生值在 login.css 里手写。
 * 抽取不到任何令牌时直接报错，避免静默生成空块把线上配色清空。
 */
function generateLoginTokens() {
  const theme = extractDeclarations(path.join(STYLES, 'style', '01-shell-theme.css'));
  const hig = extractDeclarations(path.join(STYLES, 'hig', '01-tokens.css'));
  const baseNames = [
    'color-scheme',
    '--bg',
    '--panel',
    '--panel-2',
    '--border',
    '--border-strong',
    '--text',
    '--text-muted',
    '--text-faint',
    '--accent',
    '--accent-strong',
    '--on-accent',
    '--danger',
    '--err-bg',
    '--err-border',
    '--focus-ring',
    '--focus-halo',
    '--fs-sm',
    '--fs-md',
    '--fs-base',
    '--dur-base',
    '--radius-xs',
    '--radius-sm',
    '--radius-md',
    '--radius-lg',
    '--ease',
  ];
  const themeNames = [
    'color-scheme',
    '--bg',
    '--panel',
    '--panel-2',
    '--border',
    '--border-strong',
    '--text',
    '--text-muted',
    '--text-faint',
    '--accent',
    '--accent-strong',
    '--on-accent',
    '--danger',
    '--err-bg',
    '--err-border',
  ];
  const root = theme.get(':root');
  const dark = theme.get('html[data-theme="dark"]');
  const github = theme.get('html[data-theme="github"]');
  const higRoot = hig.get(':root');
  if (!root || !dark || !github || !higRoot || !root.has('--bg') || !dark.has('--bg')) {
    throw new Error('登录页令牌生成失败：主站主题源缺少 :root / dark / github 块');
  }
  const lines = [
    `${LOGIN_BEGIN}`,
    ' * 由 scripts/build-css.mjs 从 src/styles/style/01-shell-theme.css 与',
    ' * src/styles/hig/01-tokens.css 抽取生成；请勿手改，改主题请改两份源文件。',
    ' * 登录页专有派生值（渐变 / 卡片阴影 / 光晕 / 字阶别名）写在标记块之外。',
    ' */',
    ':root {',
    ...pickDecls(root, baseNames),
    '  --muted: var(--text-muted);',
    '  --faint: var(--text-faint);',
    ...pickDecls(higRoot, [
      '--hig-fill',
      '--hig-fill-2',
      '--hig-separator',
      '--hig-tint-halo',
      '--hig-press-scale',
      '--hig-press-dur',
    ]),
    '}',
    'html[data-theme="dark"] {',
    ...pickDecls(dark, themeNames),
    '}',
    'html[data-theme="github"] {',
    ...pickDecls(github, themeNames),
    '}',
  ];
  for (const size of ['s', 'm', 'l']) {
    const selector = `html[data-font-size="${size}"]`;
    const decls = theme.get(selector);
    if (!decls?.has('font-size')) throw new Error(`登录页令牌生成失败：主站缺 ${selector}`);
    lines.push(`${selector} { font-size: ${decls.get('font-size')}; }`);
  }
  lines.push(LOGIN_END);
  return `${lines.join('\n')}\n`;
}

/** 把 GENERATED 标记块替换为新内容，保留块外所有布局与登录专有样式。 */
function replaceLoginTokens(css, generated) {
  const start = css.indexOf(LOGIN_BEGIN);
  const end = css.indexOf(LOGIN_END);
  if (start < 0 || end < 0 || end < start) {
    throw new Error('login.css 缺 LOGIN_TOKENS 标记块，请检查是否误删');
  }
  // 吞掉 END 标记后紧跟的那一个换行：generated 自身已以 \n 结尾，
  // 不吞的话每跑一次构建就在块后多留一个空行（历史重复运行的根因）。
  const afterEnd = end + LOGIN_END.length;
  const rest = css[afterEnd] === '\n' ? css.slice(afterEnd + 1) : css.slice(afterEnd);
  return `${css.slice(0, start)}${generated}${rest}`;
}

/** 校验所有分片的 @slice 标记与清单一致（替代旧的行号切片 bootstrap）。 */
function bootstrap() {
  let ok = true;
  for (const plan of Object.values(PLANS)) {
    for (const name of plan.parts) {
      try {
        readSlice(path.join(STYLES, plan.dir, name), name);
      } catch (e) {
        ok = false;
        process.stderr.write(`FAIL ${e.message}\n`);
      }
    }
  }
  if (ok) process.stdout.write('OK 所有分片 @slice 标记与清单一致\n');
  else process.exitCode = 1;
}

function aggregate(write) {
  const results = {};
  for (const [target, plan] of Object.entries(PLANS)) {
    const lines = [];
    for (const name of plan.parts) {
      lines.push(...readSlice(path.join(STYLES, plan.dir, name), name));
    }
    const out = serialize(lines);
    results[target] = out;
    if (write) writeFileSync(path.join(SRC, target), out, 'utf8');
  }
  const login = generateLoginTokens();
  results['login.css'] = login;
  if (write) {
    writeFileSync(
      LOGIN_CSS,
      replaceLoginTokens(normalize(readFileSync(LOGIN_CSS, 'utf8')), login),
      'utf8',
    );
  }
  return results;
}

/** 登录页只校验 GENERATED 块，块外布局与专有派生值仍由维护者手改。 */
function checkLogin(expected) {
  const css = normalize(readFileSync(LOGIN_CSS, 'utf8'));
  const start = css.indexOf(LOGIN_BEGIN);
  const end = css.indexOf(LOGIN_END);
  if (start < 0 || end < 0 || end < start) {
    process.stderr.write('FAIL login.css 缺 LOGIN_TOKENS 标记块\n');
    return false;
  }
  const after = end + LOGIN_END.length;
  const actual = css.slice(start, css[after] === '\n' ? after + 1 : after);
  if (normalize(actual) !== normalize(expected)) {
    process.stderr.write(
      'FAIL login.css 主题令牌与源文件不一致，请运行 node scripts/build-css.mjs\n',
    );
    return false;
  }
  process.stdout.write(`OK login.css 主题令牌与源文件一致（${Buffer.byteLength(actual)} bytes）\n`);
  return true;
}

function check() {
  let ok = true;
  const results = aggregate(false);
  for (const [target, expected] of Object.entries(results)) {
    if (target === 'login.css') {
      if (!checkLogin(expected)) ok = false;
      continue;
    }
    const actual = normalize(readFileSync(path.join(SRC, target), 'utf8'));
    if (actual === normalize(expected)) {
      process.stdout.write(
        `OK ${target} 与分片聚合结果一致（${Buffer.byteLength(actual)} bytes）\n`,
      );
    } else {
      ok = false;
      process.stderr.write(
        `FAIL ${target} 与分片聚合结果不一致，请运行 node scripts/build-css.mjs\n`,
      );
    }
  }
  process.exitCode = ok ? 0 : 1;
}

const arg = process.argv[2];
if (arg === '--bootstrap') bootstrap();
else if (arg === '--check') check();
else aggregate(true);
