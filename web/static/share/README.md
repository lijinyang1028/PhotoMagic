# PhotoMagic 分享模块（web/static/share）

负责把工作台里「已生成的照片」交给各平台插件分享。

```
web/static/share/
├── share.js              # 分享核心：取图、抛出 File、面板调度、Web Share 兜底
├── share.css             # 分享面板 / 照片卡片分享按钮样式
├── plugins/
│   ├── index.json        # 插件清单（核心启动时按此动态加载）
│   ├── tieba.js          # 百度贴吧插件（系统分享优先 + 私有 scheme 兜底）
│   └── generic.js        # 通用分享插件（纯 Web Share API，任意 App 可用）
└── README.md
```

## 数据流

1. 页面在「已处理完成」的照片卡片、以及大图预览弹窗中提供「分享」入口；
2. 分享核心通过 `GET /api/tasks/{taskId}/output/{fileId}` 取出处理后图片，
   标准化为 `File` 对象（必要时自动转 JPEG / 缩放，`payload.getShareFile()`）；
3. 核心抛出 `photomagic:image` 事件（也支持 `PhotoMagicShare.onImage(fn)` 订阅），
   然后把同一个 `File` 交给用户选中的平台插件；
4. 插件使用移动端 Web Share API（`navigator.share({ files })`）或平台私有 scheme
   完成分享，失败时回落到「保存图片 / 复制文案 / 打开网页版」。

## 在页面中使用

```js
// 打开分享面板
PhotoMagicShare.open(outputUrl, {
  title: 'PhotoMagic｜照片名',
  text: '用 PhotoMagic 处理的一张照片',
  fileName: 'photo.jpg',
  meta: { taskId, fileId },
});

// 直接分享到指定插件（不弹面板）
await PhotoMagicShare.shareTo('tieba', outputUrl, { title, text });

// 接收“抛出的图片文件”
window.addEventListener('photomagic:image', (event) => {
  const { file, objectUrl, name, meta } = event.detail;
  console.log(file, objectUrl, name, meta);
});
// 或
const off = PhotoMagicShare.onImage((payload) => { /* ... */ });
```

## 新增一个平台插件

1. 在 `plugins/` 下新建 `<platform>.js`（写法可参考 `tieba.js`）；
2. 调用 `PhotoMagicShare.register({ ... })` 注册；
3. 在 `plugins/index.json` 的 `plugins` 数组里登记 `{ "id": "<platform>", "script": "<platform>.js", "enabled": true }`。

插件对象字段：

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `id` | 是 | 唯一 id，`[a-z0-9_.-]` |
| `name` / `description` / `icon` | 否 | 分享面板展示信息，`icon` 为静态 SVG 字符串 |
| `order` | 否 | 排序，越小越靠前 |
| `available(features)` | 否 | 返回布尔值控制是否展示 |
| `panel(payload, ui)` | 否 | 自定义面板；调用 `ui.mount(node)` 后返回 `true` |
| `share(payload, ui)` | 是* | 无自定义面板时的默认分享动作 |

\* `panel` 与 `share` 至少实现一个。

`payload` 字段见 `share.js` 头部注释；`ui` 提供：
`mount / title / setStatus / setBusy / toast / close / back / copy /
saveImage / systemShare / openUrl / openAppSchemes / features`。

## 移动端注意事项

- Web Share API（`navigator.share`）只在**安全上下文**可用：`https://` 或 `localhost`。
  如果用 `http://局域网IP:8000` 在手机上访问，浏览器不会提供 `navigator.share`，
  此时贴吧插件会走「保存图片 + 私有 scheme 唤起 App + 复制文案」的兜底路径，
  通用插件则直接提示不可用并退化为保存图片 / 复制文案。
- iOS 上 `navigator.share` 必须由用户手势直接触发，图片准备过程过长可能丢失手势；
  插件已尽量提前准备图片，失败时会给出提示。
- 私有 scheme 是否可用取决于 App 版本、系统与浏览器拦截策略，
  `openAppSchemes` 通过页面是否被切到后台判断唤起是否成功，失败会提示打开网页版。

## 已实现插件

### 百度贴吧（tieba）

贴吧插件是**混合方案**：主路径是 Web Share API，私有 scheme 只作为兜底。

- 「系统分享（带图片）」：`navigator.share({ files })`，在系统面板中选择百度贴吧，带图发帖最可靠；
- 「保存图片并唤起贴吧 App」：保存图片、复制文案后，依次尝试 Android `intent://`
  （`com.baidu.tieba`）与 `baidutieba://` / `tieba://` 私有 scheme；
- 「仅保存图片」「复制文案」「打开网页版贴吧」作为兜底；
- 支持填写贴吧名（用于直达对应贴吧）、帖子标题和正文。

> 贴吧 App 的私有链接没有可用的本地图片传递通道，所以「私有 API 唤起」只负责打开 App；
> 图片需要走系统分享或先保存到相册。这一点在面板提示中已向用户说明。

### 通用分享（generic）

纯 Web Share API 插件，不绑定具体平台，适合分享到微信 / QQ / 微博 / 小红书等任意已安装 App：

- 「系统分享（图片 + 文案）」：`navigator.share({ files })`；
- 浏览器不支持带图片分享时退化为「仅分享文字」；
- 「保存图片」「复制文案」作为兜底；
- 可编辑分享标题与文案；
- 当页面不在安全上下文（如 `http://局域网IP`）时，面板会明确提示原因。

> 通用插件存在时，核心层不再重复显示「系统分享」入口（由插件接管）； 
> 若通用插件被停用，核心仍保留 `navigator.share` 的基础入口。
