# local-notebook canvas vendor 库

本目录只放**离线可用的浏览器构建产物**，由 `canvas/index.html` 用相对路径 `<script src="vendor/...">` 加载，不走 CDN、不联网。
全部浏览器产物已核对：**无 `eval(` / `new Function`**，无外部请求。

## 文件清单

| 文件 | 来源包 / 版本 | 许可证 | 大小 |
|---|---|---|---|
| `page-flip.browser.js` | npm `page-flip@2.0.7`（Nodlik/StPageFlip），`dist/js/page-flip.browser.js` | MIT（`LICENSE-page-flip.txt`） | 44,058 B |
| `stPageFlip.css` | 同包，`src/Style/stPageFlip.css` | MIT | 815 B |
| `marked.umd.js` | npm `marked@18.4.4`，`lib/marked.umd.js` | MIT（`LICENSE-marked.txt`） | 67,213 B |
| `purify.min.js` | npm `dompurify@3.5.2`，`dist/purify.min.js` | MPL-2.0 OR Apache-2.0（两份许可证均已附） | 33,266 B |
| `LICENSE-*.txt` | 各包原样许可证 | — | — |

合计 8 个文件约 177 KB，满足 canvas 限制（≤50 文件、单文件 ≤2 MiB、总计 ≤4 MiB）。

来源：
- https://www.npmjs.com/package/page-flip/v/2.0.7
- https://www.npmjs.com/package/marked/v/18.4.4
- https://www.npmjs.com/package/dompurify/v/3.5.2
- 下载源：`https://registry.npmmirror.com/<pkg>/-/<pkg>-<version>.tgz`

> 注：page-flip 的 npm 包只发布未压缩的 `page-flip.browser.js`（jsDelivr 的 `.min.js` 是 CDN 现场压缩的），这里保留原样的未压缩文件。

## 加载方式（index.html）

```html
<link rel="stylesheet" href="vendor/stPageFlip.css">
<script src="vendor/page-flip.browser.js"></script>  <!-- 全局 St.PageFlip -->
<script src="vendor/marked.umd.js"></script>        <!-- 全局 marked -->
<script src="vendor/purify.min.js"></script>        <!-- 全局 DOMPurify -->
```

## St.PageFlip（page-flip 2.0.7）用法

浏览器全局：`St.PageFlip`。

```js
const container = document.getElementById('book'); // 需要一个有明确宽高的父元素
const flip = new St.PageFlip(container, {
  width: 320,              // 单页宽（逻辑像素）
  height: 480,             // 单页高
  size: 'stretch',         // 'fixed' | 'stretch'
  minWidth: 260, maxWidth: 480,
  minHeight: 320, maxHeight: 720,
  showCover: false,        // 单页模式页面成对；不需要封面单独一页时设 false
  usePortrait: true,       // 窄屏自动切单页（注意：会 clone 页面 DOM）
  startPage: 0,            // 起始页（0 起）
  drawShadow: true,
  flippingTime: 600,
  useMouseEvents: true,    // 同时支持触控/鼠标滑动
  swipeDistance: 30,
});
```

页面 DOM 要求：每页是一个普通元素（推荐 `<div>`），内部放该页完整 HTML；元素可以先在文档里，也可以传入后由库包成 `.stf__item`：

```js
// 方式 A：已有 DOM 节点（不能是隐藏到零尺寸的元素）
flip.loadFromHTML(document.querySelectorAll('.my-page'));

// 方式 B：临时容器里拼好再传 DOM 节点数组
const pages = data.pages.map(function (p) {
  const el = document.createElement('div');
  el.className = 'my-page';
  el.innerHTML = '<h2>...</h2>' + DOMPurify.sanitize(marked.parse(p.summary || ''));
  return el;
});
flip.loadFromHTML(pages);
```

常用方法：
- `loadFromHTML(items)` — 首次装载 / 重装页面（`items`: NodeList 或 HTMLElement[]）
- `updateFromHtml(items)` — 内容变更后更新现有页（推荐用于刷新，避免重建）
- `flipNext(corner)` / `flipPrev(corner)` — 带动画翻下一页/上一页（`corner` 省略即可）
- `turnToPage(index)` — 无动画跳页；`getCurrentPageIndex()`、`getPageCount()` 读状态
- `destroy()` — 卸载（移除根节点与事件）；重新初始化前必须先调用
- 事件：`flip.on('flip', (e) => { e.data })`，`changeState` 等，详见包 README

移动端注意：
1. 触控翻页已内建（`useMouseEvents` 与 `usePortrait`），无需额外绑定。
2. `usePortrait: true` 会克隆页面元素，若之后自己改 DOM 必须用 `updateFromHtml` 且注意克隆不会自动同步；数据重绘场景可设 `usePortrait: false` 并在窄屏用单页尺寸。
3. 父容器必须有实际尺寸；字体/样式应写进页面元素内部，避免克隆后丢样式。
4. 与 `dshCanvas.invoke('next'/'prev')` 配合时，先 `flipNext()` 动画，再调用宿主翻页；宿主返回新 `data` 后用 `updateFromHtml` 或 `loadFromHTML` 更新。

## marked（18.4.4）

```js
marked.setOptions({ gfm: true, breaks: true });
const html = marked.parse(markdownText); // 返回 HTML 字符串
```

## DOMPurify（3.5.2）

```js
const safe = DOMPurify.sanitize(marked.parse(text), {
  FORBID_TAGS: ['style', 'script', 'iframe', 'form'],
  FORBID_ATTR: ['style', 'onerror', 'onclick'],
});
el.innerHTML = safe; // 只把净化后的结果写进 DOM
```

## 现有 DSH 记事本插件调研结论

- `zmskco/dsh-notebook`（npm `@zmskco/dsh-notebook`）：Cordis / DSH 网页插件，工作区文件树 + 编辑器，不是 dsh-go canvas，不能直接装进本插件。
- `wyzh0117/dsh-notebook`：DSH 官网侧边栏记事本（Cordis 插件），同样不是 canvas 形态。
- 未发现可用的 dsh-go canvas 翻页记事本开源插件；本插件沿用现有 `local-notebook` 自研 canvas，翻页与 Markdown 用上述三个 MIT/双许可库。

## canvas 当前实现（notebook.js）

`index.html` 只引用 `vendor/` 下的离线文件与同目录 `notebook.js`，没有外链字体、脚本或网络请求：

```html
<link rel="stylesheet" href="vendor/stPageFlip.css">
<script src="vendor/page-flip.browser.js"></script>  <!-- window.St.PageFlip -->
<script src="vendor/marked.umd.js"></script>        <!-- window.marked -->
<script src="vendor/purify.min.js"></script>        <!-- window.DOMPurify -->
<script src="notebook.js"></script>
```

数据形态（宿主 `local-notebook/lib` 的 `canvasPayload()`）：

```
{ enabled, kindTitle, updatedAt, totalPages,
  pages: [{ title, sectionId, summary, entries: [{ label, text, time? }], continued }],
  note }
```

`window.dshCanvas.onInit` / `onPatch` 同时接受 `{ data: {...} }` 包装和直接传入数据对象；旧版单页形态（无 `pages` 数组、带 `summary`/`pageNumber`）会被拼成单页兼容显示。

- **页面渲染**：每一页由 `notebook.js` 先建好 DOM（`.page` → `.page-inner`），再用 `flip.loadFromHTML(pageEls)` 挂载；`summary` 走 `marked.parse` + `DOMPurify.sanitize`（禁止 `script/style/iframe/form/img/video` 等标签、内联 `style` 和 `on*` 属性，Markdown 图片/外链资源不会触发网络加载），`entries` 以纯文本卡片渲染（`textContent`，不解析 HTML）。
- **本地翻页**：上一页/下一页按钮直接调用 `flipPrev()` / `flipNext()`，由 StPageFlip 播放动画；不再 `invoke('next'|'prev')`。触控/鼠标滑动、竖屏单页/横屏双页由库处理（`usePortrait: true`、`showCover: false`）。
- **刷新**：刷新按钮调用 `window.dshCanvas.invoke('refresh', {})`，宿主重新拉取并推送新数据；`onInit`/`onPatch` 收到后用 `flip.updateFromHtml(新节点)` 更新（保留当前页索引；页数减少时收束到末页）。若此时正在翻页动画中（`getState() !== 'read'`），更新会等到 `changeState → read` 后再执行。`updateFromHtml` 抛错时回退为销毁并重建实例（`PageFlip.destroy()` 会移除 `#book`，因此重建时新建节点）。
- **状态区**：加载中、空（含空占位页面识别）、`enabled: false` 已关闭、读取失败（`note` 以「读取失败」开头）四种清晰中文状态；有旧页但读取失败时保留页面并在顶部显示错误横幅。状态切换时销毁实例、隐藏书页；重新进入内容态时重新挂载。
- **宿主高度**：首次 `window.dshCanvas.ready(height)`，后续内容/主题/窗口尺寸变化用 `window.dshCanvas.resize(height)`（数值变化 ≥2px 才发送）。

验证（本机执行）：

```sh
node --check canvas/notebook.js
node /root/.dsh/skills/dsh-go-plugin/kit/bin/check.mjs /root/.dsh/dsh-go/plugins/local-notebook --load --lang zh
```

另用 jsdom（`/tmp/canvas-test`，不进插件目录）验证了：vendor 全局 `St.PageFlip/marked/DOMPurify` 可用、3 页 `loadFromHTML`、XSS 净化、条目纯文本卡片、按钮本地翻页、刷新 `invoke('refresh')` 与 `updateFromHtml` 更新、翻页中更新延迟到 read、横屏双页翻页、空/关闭/错误状态与重启挂载、高度 `ready/resize` 同步，全部通过。

> 注：`canvas/` 是静态文件，直接更新即可；`lib/index.js`（T2 的 `canvasPayload`）需要引擎重启后才生效。canvas 已兼容旧版单页推送，重启前也不会空白/报错。
