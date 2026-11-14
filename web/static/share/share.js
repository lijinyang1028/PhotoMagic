/*!
 * PhotoMagic Share Core v1.0.0
 * ============================================================
 * 职责：
 *   1. 把「已生成的照片」从后端接口取出，标准化成 File 对象（抛出图片文件）；
 *   2. 通过 photomagic:image 事件 / PhotoMagicShare.onImage() 把 File 交给监听者；
 *   3. 调度 web/static/share/plugins/ 下的各平台插件完成分享。
 *
 * 插件只需实现：
 *   PhotoMagicShare.register({
 *     id, name, description, icon, order,
 *     available(ctx),           // 可选
 *     panel(payload, ui),       // 可选：自定义界面，调用 ui.mount(node) 后返回 true
 *     share(payload, ui),       // 无自定义界面时的默认动作
 *   });
 *
 * 图片交接契约（payload）：
 *   payload.file / payload.blob  原始 File（POST 接口拿到的处理后图片）
 *   payload.objectUrl            预览用 blob: URL（面板关闭后释放）
 *   payload.name / type / size / width / height
 *   payload.title / text / url   分享文案
 *   payload.meta                 调用方透传的元信息（taskId / fileId 等）
 *   payload.getShareFile(opts)   取可分享副本（必要时转码 / 缩放），返回 Promise<File>
 *   payload.release()            释放资源（核心在面板关闭时调用）
 *
 * 依赖：style.css 中的 CSS 变量与 .btn/.input/.spinner 基础样式。
 * ============================================================
 */
(function (global) {
  'use strict';

  const VERSION = '1.0.0';
  const MANIFEST_URL = '/static/share/plugins/index.json';
  const PLUGIN_DIR = '/static/share/plugins/';
  const WEB_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
  const MIME_BY_EXT = {
    jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp',
    gif: 'image/gif', tif: 'image/tiff', tiff: 'image/tiff', heic: 'image/heic',
    heif: 'image/heif', bmp: 'image/bmp', avif: 'image/avif',
  };
  const EXT_BY_MIME = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };

  const MAX_EDGE = 4096;
  const SHARE_QUALITY = 0.92;
  const MAX_SHARE_BYTES = 20 * 1024 * 1024;

  const registry = new Map();
  const imageListeners = new Set();
  const loadedScripts = new Set();

  let pluginsLoaded = false;
  let pluginsLoading = null;

  let opened = false;
  let currentPayload = null;
  let currentPluginId = null;
  let uiRefs = null;
  let keyHandler = null;

  const env = {
    mobile: /Android|iPhone|iPad|iPod|Mobile|HarmonyOS/i.test(navigator.userAgent || '') ||
      (navigator.maxTouchPoints || 0) > 1,
    ios: /iPhone|iPad|iPod/i.test(navigator.userAgent || '') ||
      (/Macintosh/i.test(navigator.userAgent || '') && (navigator.maxTouchPoints || 0) > 1),
    android: /Android/i.test(navigator.userAgent || ''),
    secureContext: typeof global.isSecureContext === 'boolean' ? global.isSecureContext : true,
    webShare: typeof navigator.share === 'function',
  };

  // ================= 基础工具 =================

  function notify(message, type) {
    const kind = type === 'warn' ? 'info' : (type || 'info');
    if (typeof global.toast === 'function') {
      try { global.toast(message, kind); return; } catch (e) { /* 忽略 */ }
    }
    if (kind === 'error') console.error('[PhotoMagic Share]', message);
    else console.info('[PhotoMagic Share]', message);
  }

  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const key of Object.keys(attrs)) {
        const value = attrs[key];
        if (value == null) continue;
        if (key === 'class') node.className = value;
        else if (key === 'text') node.textContent = value;
        else if (key === 'html') node.innerHTML = value; // 仅允许插件传入自身静态图标
        else if (key === 'hidden' || key === 'disabled') node[key] = !!value;
        else if (key.slice(0, 2) === 'on' && typeof value === 'function') {
          node.addEventListener(key.slice(2).toLowerCase(), value);
        } else {
          node.setAttribute(key, String(value));
        }
      }
    }
    appendChildren(node, children);
    return node;
  }

  function appendChildren(node, children) {
    if (children == null) return;
    const list = Array.isArray(children) ? children : [children];
    for (const child of list) {
      if (child == null || child === false) continue;
      node.append(child && child.nodeType ? child : document.createTextNode(String(child)));
    }
  }

  function basename(path) {
    const raw = String(path == null ? '' : path).split(/[?#]/)[0];
    const parts = raw.split(/[\\/]/);
    return parts[parts.length - 1] || '';
  }

  function extname(name) {
    const match = /\.([A-Za-z0-9]{1,8})$/.exec(String(name || ''));
    return match ? match[1].toLowerCase() : '';
  }

  function mimeFromName(name) {
    return MIME_BY_EXT[extname(name)] || '';
  }

  function extFromMime(type) {
    return EXT_BY_MIME[String(type || '').toLowerCase()] || 'jpg';
  }

  function ensureFileName(name, type) {
    let result = String(name == null ? '' : name).trim().replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_');
    if (!result) result = 'photomagic';
    const ext = extFromMime(type);
    const current = extname(result);
    if (!current || !MIME_BY_EXT[current]) result = result.replace(/\.[A-Za-z0-9]{1,8}$/, '') + '.' + ext;
    return result;
  }

  function formatSize(bytes) {
    const value = Number(bytes) || 0;
    if (value >= 1024 * 1024) return (value / 1024 / 1024).toFixed(1) + ' MB';
    if (value >= 1024) return Math.round(value / 1024) + ' KB';
    return value + ' B';
  }

  function absoluteUrl(value) {
    try { return new URL(String(value), global.location.href).href; } catch (e) { return ''; }
  }

  function errorText(err) {
    if (!err) return '未知错误';
    return err.message ? String(err.message) : String(err);
  }

  function filenameFromContentDisposition(value) {
    const header = String(value || '');
    if (!header) return '';
    let match = /filename\*\s*=\s*([^;]+)/i.exec(header);
    if (match) {
      const raw = match[1].trim().replace(/^["']|["']$/g, '');
      const parts = raw.split("''");
      const encoded = parts.length > 1 ? parts.slice(1).join("''") : raw;
      try { return decodeURIComponent(encoded); } catch (e) { /* 继续 */ }
    }
    match = /filename\s*=\s*("([^"]*)"|[^;]+)/i.exec(header);
    if (match) {
      const raw = String(match[2] != null ? match[2] : match[1]).trim();
      try { return decodeURIComponent(raw); } catch (e) { return raw; }
    }
    return '';
  }

  /**
   * 从同源接口取出图片文件。优先使用响应头里的文件名 / MIME。
   */
  async function fetchImageFile(url, fallbackName) {
    const response = await fetch(url, { credentials: 'same-origin', cache: 'no-store' });
    if (!response.ok) throw new Error('HTTP ' + response.status);
    const blob = await response.blob();
    let type = String(blob.type || response.headers.get('content-type') || '')
      .split(';')[0].trim().toLowerCase();
    const filename = filenameFromContentDisposition(response.headers.get('content-disposition')) ||
      fallbackName || basename(url);
    if (!type || type === 'application/octet-stream' || type === 'binary/octet-stream') {
      type = mimeFromName(filename) || 'image/jpeg';
    }
    return new File([blob], ensureFileName(filename, type), { type, lastModified: Date.now() });
  }

  // ================= 图片解码 / 转码 =================

  function probeImageSize(file) {
    return new Promise(function (resolve, reject) {
      const url = URL.createObjectURL(file);
      const image = new Image();
      image.onload = function () {
        const size = { width: image.naturalWidth, height: image.naturalHeight };
        URL.revokeObjectURL(url);
        resolve(size);
      };
      image.onerror = function () {
        URL.revokeObjectURL(url);
        reject(new Error('图片无法解码'));
      };
      image.src = url;
    });
  }

  function loadImageElement(file) {
    return new Promise(function (resolve, reject) {
      const url = URL.createObjectURL(file);
      const image = new Image();
      image.onload = function () {
        resolve({
          image: image,
          width: image.naturalWidth,
          height: image.naturalHeight,
          release: function () { try { URL.revokeObjectURL(url); } catch (e) { /* 忽略 */ } },
        });
      };
      image.onerror = function () {
        try { URL.revokeObjectURL(url); } catch (e) { /* 忽略 */ }
        reject(new Error('图片无法解码（该格式可能不被浏览器支持）'));
      };
      image.src = url;
    });
  }

  function canvasToBlob(canvas, type, quality) {
    return new Promise(function (resolve, reject) {
      canvas.toBlob(function (blob) {
        if (blob) resolve(blob);
        else reject(new Error('图片编码失败'));
      }, type, quality);
    });
  }

  /**
   * 生成适合分享的文件：平台不支持/过大时转成 JPEG 并缩放。
   * 已满足条件的原图会直接返回，避免二次压缩。
   */
  async function prepareShareFile(payload, options) {
    const opts = options || {};
    const maxEdge = Math.max(320, Number(opts.maxEdge) || MAX_EDGE);
    const quality = opts.quality == null ? SHARE_QUALITY : Number(opts.quality);
    const file = payload && payload.file;
    if (!file || !file.size) throw new Error('图片文件为空');

    const type = String(file.type || '').toLowerCase();
    const nativeType = WEB_IMAGE_TYPES.indexOf(type) >= 0;

    let size = null;
    try { size = await probeImageSize(file); } catch (e) { size = null; }

    if (nativeType && size && Math.max(size.width, size.height) <= maxEdge && file.size <= MAX_SHARE_BYTES) {
      return file;
    }

    const decoded = await loadImageElement(file);
    try {
      const scale = Math.min(1, maxEdge / Math.max(decoded.width, decoded.height));
      const width = Math.max(1, Math.round(decoded.width * scale));
      const height = Math.max(1, Math.round(decoded.height * scale));
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('无法创建画布');
      const outputType = (nativeType && type !== 'image/gif') ? type : 'image/jpeg';
      if (outputType === 'image/jpeg') {
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, width, height);
      }
      ctx.drawImage(decoded.image, 0, 0, width, height);
      const blob = await canvasToBlob(canvas, outputType, quality);
      return new File(
        [blob],
        ensureFileName(payload.name || 'photomagic', outputType),
        { type: outputType, lastModified: Date.now() }
      );
    } finally {
      decoded.release();
    }
  }

  // ================= “抛出图片文件” =================

  /**
   * 把任意图片来源标准化为 File，并抛出 photomagic:image 事件。
   * @param {File|Blob|ArrayBuffer|string|{file:File,url?:string}} source
   * @param {object} meta { fileName, title, text, url, taskId, fileId, ... }
   */
  async function emitImage(source, meta) {
    meta = meta || {};
    let file = null;
    let sourceUrl = typeof source === 'string' ? source : '';

    if (source instanceof Blob) {
      const type = source.type || mimeFromName(meta.fileName || '') || 'image/jpeg';
      file = source instanceof File
        ? source
        : new File([source], ensureFileName(meta.fileName || 'photomagic', type), { type });
    } else if (source && source.file instanceof Blob) {
      file = source.file;
      sourceUrl = source.url || sourceUrl;
    } else if (typeof source === 'string') {
      file = await fetchImageFile(source, meta.fileName);
    } else if (source instanceof ArrayBuffer || ArrayBuffer.isView(source)) {
      const blob = new Blob([source], { type: meta.mimeType || 'image/jpeg' });
      file = new File([blob], ensureFileName(meta.fileName || 'photomagic', blob.type), { type: blob.type });
    }

    if (!file || !file.size) throw new Error('无法准备分享用的图片文件');

    const payload = {
      file: file,
      blob: file,
      objectUrl: URL.createObjectURL(file),
      name: ensureFileName(meta.fileName || file.name || 'photomagic', file.type || mimeFromName(file.name)),
      type: file.type || 'application/octet-stream',
      size: file.size,
      width: 0,
      height: 0,
      title: meta.title || file.name || 'PhotoMagic 照片',
      text: meta.text || '',
      url: meta.url || (sourceUrl ? absoluteUrl(sourceUrl) : ''),
      imageUrl: sourceUrl ? absoluteUrl(sourceUrl) : '',
      meta: meta,
      released: false,
      release: null,
      getShareFile: null,
    };

    try {
      const dims = await probeImageSize(file);
      payload.width = dims.width;
      payload.height = dims.height;
    } catch (e) { /* 尺寸拿不到不影响分享 */ }

    let shareFilePromise = null;
    payload.getShareFile = function (options) {
      if (!shareFilePromise) {
        shareFilePromise = prepareShareFile(payload, options).catch(function (err) {
          shareFilePromise = null;
          throw err;
        });
      }
      return shareFilePromise;
    };

    payload.release = function () {
      if (payload.released) return;
      payload.released = true;
      if (payload.objectUrl) {
        try { URL.revokeObjectURL(payload.objectUrl); } catch (e) { /* 忽略 */ }
      }
      payload.objectUrl = '';
    };

    for (const listener of imageListeners) {
      try { listener(payload); } catch (err) { console.error('[PhotoMagic Share] 图片监听器执行失败', err); }
    }
    try {
      global.dispatchEvent(new CustomEvent('photomagic:image', { detail: payload }));
    } catch (e) { /* 自定义事件不可用时忽略 */ }

    return payload;
  }

  function onImage(listener) {
    if (typeof listener !== 'function') throw new Error('onImage 需要一个函数');
    imageListeners.add(listener);
    return function () { imageListeners.delete(listener); };
  }

  // ================= 分享能力工具 =================

  function canShareFiles(file) {
    if (!file || typeof navigator.share !== 'function' || typeof navigator.canShare !== 'function') return false;
    try { return !!navigator.canShare({ files: [file] }); } catch (e) { return false; }
  }

  async function copyText(text) {
    const value = String(text == null ? '' : text);
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(value);
        return true;
      }
    } catch (e) { /* 退回复制方案 */ }
    try {
      const textarea = document.createElement('textarea');
      textarea.value = value;
      textarea.setAttribute('readonly', '');
      textarea.style.position = 'fixed';
      textarea.style.top = '-1000px';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      const ok = document.execCommand && document.execCommand('copy');
      textarea.remove();
      return !!ok;
    } catch (e) {
      return false;
    }
  }

  function downloadFile(file, name) {
    if (!file) throw new Error('没有可下载的图片');
    const url = URL.createObjectURL(file);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = name || file.name || 'photomagic.jpg';
    anchor.rel = 'noopener';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(function () { try { URL.revokeObjectURL(url); } catch (e) { /* 忽略 */ } }, 15000);
  }

  function downloadPayload(payload) {
    if (!payload || !payload.file) throw new Error('没有可保存的图片');
    downloadFile(payload.file, payload.name);
  }

  function openUrl(url) {
    if (!url) return;
    let target = String(url);
    if (!/^[a-z][a-z0-9+.-]*:/i.test(target)) {
      target = absoluteUrl(target) || target;
    }
    global.open(target, '_blank', 'noopener');
  }

  /**
   * 尝试唤起 App 的私有 scheme。页面被切到后台 / 触发 pagehide 视为唤起成功。
   * @returns {Promise<'opened'|'blocked'|'unavailable'>}
   */
  function openAppSchemes(schemes, fallbackUrl) {
    const list = (Array.isArray(schemes) ? schemes : [schemes])
      .filter(Boolean)
      .map(function (scheme) {
        let value = String(scheme);
        if (fallbackUrl && /^intent:/i.test(value) && value.indexOf('browser_fallback_url') < 0) {
          value = value.replace(/;end$/i, ';S.browser_fallback_url=' + encodeURIComponent(fallbackUrl) + ';end');
        }
        return value;
      });

    if (!list.length) return Promise.resolve('unavailable');

    return new Promise(function (resolve) {
      let index = 0;
      let finished = false;
      let timer = null;

      function cleanup() {
        document.removeEventListener('visibilitychange', onVisibilityChange);
        global.removeEventListener('pagehide', onPageHide);
        if (timer) { clearTimeout(timer); timer = null; }
      }

      function finish(result) {
        if (finished) return;
        finished = true;
        cleanup();
        resolve(result);
      }

      function onVisibilityChange() {
        if (document.hidden) finish('opened');
      }

      function onPageHide() { finish('opened'); }

      function tryNext() {
        if (finished) return;
        if (index >= list.length) { finish('blocked'); return; }
        const scheme = list[index++];
        try {
          if (/^intent:/i.test(scheme)) {
            // Android 的 intent: 链接必须走顶层跳转
            global.location.href = scheme;
          } else {
            // 自定义 scheme 用隐藏 iframe，避免浏览器跳到错误页
            const frame = document.createElement('iframe');
            frame.style.display = 'none';
            frame.setAttribute('aria-hidden', 'true');
            frame.src = scheme;
            document.body.appendChild(frame);
            setTimeout(function () { try { frame.remove(); } catch (e) { /* 忽略 */ } }, 1500);
          }
        } catch (e) {
          try { global.location.href = scheme; } catch (err) { /* 忽略 */ }
        }
        timer = setTimeout(function () {
          timer = null;
          if (document.hidden) { finish('opened'); return; }
          tryNext();
        }, 900);
      }

      document.addEventListener('visibilitychange', onVisibilityChange);
      global.addEventListener('pagehide', onPageHide);
      tryNext();
    });
  }

  async function systemShare(payload) {
    if (!payload) throw new Error('没有可分享的图片');
    if (typeof navigator.share !== 'function') {
      throw new Error('当前浏览器不支持系统分享（需移动端浏览器，且页面运行在 HTTPS 或 localhost 下）');
    }
    let file = null;
    try { file = await payload.getShareFile({ maxEdge: MAX_EDGE, quality: SHARE_QUALITY }); } catch (e) { file = null; }

    if (file && canShareFiles(file)) {
      await navigator.share({ files: [file], title: payload.title, text: payload.text });
      return true;
    }

    const data = { title: payload.title, text: payload.text };
    if (payload.url) data.url = payload.url;
    await navigator.share(data);
    return true;
  }

  // ================= 插件注册 / 加载 =================

  function normalizePlugin(plugin) {
    if (!plugin || typeof plugin !== 'object') throw new Error('插件必须是对象');
    const id = String(plugin.id || '').trim();
    if (!/^[a-z0-9][a-z0-9_.-]{0,63}$/i.test(id)) throw new Error('插件 id 非法: ' + id);
    if (typeof plugin.share !== 'function' && typeof plugin.panel !== 'function') {
      throw new Error('插件 ' + id + ' 至少需要 share() 或 panel()');
    }
    return {
      id: id,
      name: String(plugin.name || id),
      description: String(plugin.description || ''),
      icon: typeof plugin.icon === 'string' ? plugin.icon : '',
      order: Number.isFinite(plugin.order) ? plugin.order : 100,
      available: typeof plugin.available === 'function' ? plugin.available : null,
      panel: typeof plugin.panel === 'function' ? plugin.panel : null,
      share: typeof plugin.share === 'function' ? plugin.share : null,
    };
  }

  function register(plugin) {
    const normalized = normalizePlugin(plugin);
    registry.set(normalized.id, normalized);
    if (opened && !currentPluginId) renderPluginList();
    return normalized.id;
  }

  function unregister(id) {
    return registry.delete(String(id));
  }

  function getPlugins() {
    return Array.from(registry.values()).sort(function (a, b) {
      return (a.order - b.order) || a.name.localeCompare(b.name);
    });
  }

  function injectScript(src) {
    return new Promise(function (resolve, reject) {
      const script = document.createElement('script');
      script.src = src;
      script.async = true;
      script.onload = function () { resolve(); };
      script.onerror = function () { reject(new Error('插件脚本加载失败: ' + src)); };
      document.head.appendChild(script);
    });
  }

  /**
   * 按 plugins/index.json 清单自动加载插件脚本（同源，CSP 允许）。
   * 已通过 <script> 静态引入或已注册的插件会被跳过。
   */
  function loadPlugins() {
    if (pluginsLoaded) return Promise.resolve(getPlugins());
    if (pluginsLoading) return pluginsLoading;

    pluginsLoading = (async function () {
      try {
        const response = await fetch(MANIFEST_URL, { cache: 'no-store' });
        if (response.ok) {
          const data = await response.json();
          const entries = Array.isArray(data) ? data : (data && Array.isArray(data.plugins) ? data.plugins : []);
          for (const entry of entries) {
            if (!entry || entry.enabled === false) continue;
            const id = String(entry.id || '');
            const scriptName = String(entry.script || '');
            if (!id || !scriptName || registry.has(id)) continue;
            if (loadedScripts.has(scriptName)) continue;
            loadedScripts.add(scriptName);
            try {
              await injectScript(PLUGIN_DIR + scriptName);
            } catch (err) {
              console.warn('[PhotoMagic Share]', errorText(err));
            }
          }
        }
      } catch (err) {
        // 清单缺失不影响已静态引入的插件
        console.warn('[PhotoMagic Share] 插件清单加载失败:', errorText(err));
      }
      pluginsLoaded = true;
      return getPlugins();
    })();

    return pluginsLoading;
  }

  // ================= 分享面板 UI =================

  function ensureUIRefs() {
    if (uiRefs) return uiRefs;

    const overlay = el('div', { class: 'pm-share-overlay', 'aria-hidden': 'true' });
    const sheet = el('div', {
      class: 'pm-share-sheet',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': '分享照片',
    });
    const backBtn = el('button', { class: 'icon-btn pm-share-back', type: 'button', title: '返回', 'aria-label': '返回' }, '‹');
    const titleEl = el('h3', { class: 'pm-share-title', text: '分享照片' });
    const closeBtn = el('button', { class: 'icon-btn pm-share-close', type: 'button', title: '关闭', 'aria-label': '关闭' }, '✕');
    const head = el('div', { class: 'pm-share-head' }, [backBtn, titleEl, closeBtn]);

    const previewImg = el('img', { class: 'pm-share-preview-img', alt: '' });
    const previewName = el('div', { class: 'pm-share-preview-name' });
    const previewMeta = el('div', { class: 'pm-share-preview-meta text-muted text-sm' });
    const preview = el('div', { class: 'pm-share-preview' }, [
      previewImg,
      el('div', { class: 'pm-share-preview-info' }, [previewName, previewMeta]),
    ]);

    const body = el('div', { class: 'pm-share-body' });
    const status = el('div', { class: 'pm-share-status', hidden: true });
    const foot = el('div', { class: 'pm-share-foot text-muted text-sm' }, '图片只在本机浏览器中准备，分享时会按平台要求自动压缩。');
    const inner = el('div', { class: 'pm-share-inner' }, [preview, body, status, foot]);
    sheet.append(head, inner);
    overlay.append(sheet);
    document.body.append(overlay);

    backBtn.addEventListener('click', function () { renderPluginList(); });
    closeBtn.addEventListener('click', close);
    overlay.addEventListener('click', function (event) {
      if (event.target === overlay) close();
    });

    uiRefs = {
      overlay, sheet, head, backBtn, titleEl, closeBtn,
      previewImg, previewName, previewMeta, body, status, foot, inner,
    };
    return uiRefs;
  }

  function setStatus(message, kind) {
    if (!uiRefs) return;
    const node = uiRefs.status;
    node.className = 'pm-share-status' + (kind ? ' pm-share-status-' + kind : '');
    if (!message) {
      node.textContent = '';
      node.hidden = true;
      return;
    }
    node.textContent = message;
    node.hidden = false;
  }

  function getFeatures() {
    return {
      mobile: env.mobile,
      ios: env.ios,
      android: env.android,
      secureContext: env.secureContext,
      webShare: env.webShare,
    };
  }

  function renderPreview(payload) {
    const refs = ensureUIRefs();
    refs.previewImg.src = payload.objectUrl;
    refs.previewImg.alt = payload.name;
    refs.previewName.textContent = payload.name;
    const dims = payload.width && payload.height ? payload.width + ' × ' + payload.height + ' · ' : '';
    refs.previewMeta.textContent = dims + formatSize(payload.size) + (payload.type ? ' · ' + payload.type : '');
  }

  function defaultPluginIcon() {
    return '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12v7a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-7"/><path d="M16 6l-4-4-4 4"/><path d="M12 2v13"/></svg>';
  }

  function systemIcon() {
    return '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 16V4"/><path d="M8 8l4-4 4 4"/><path d="M4 16v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3"/></svg>';
  }

  function downloadIcon() {
    return '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4v12"/><path d="M8 12l4 4 4-4"/><path d="M4 20h16"/></svg>';
  }

  function actionRow(name, description, iconHtml, handler) {
    const row = el('button', { class: 'pm-share-item', type: 'button' }, [
      el('span', { class: 'pm-share-item-icon', html: iconHtml }),
      el('span', { class: 'pm-share-item-text' }, [
        el('span', { class: 'pm-share-item-name', text: name }),
        el('span', { class: 'pm-share-item-desc', text: description }),
      ]),
      el('span', { class: 'pm-share-chevron', 'aria-hidden': 'true', text: '›' }),
    ]);
    row.addEventListener('click', handler);
    return row;
  }

  function handleShareError(err) {
    if (err && err.name === 'AbortError') {
      setStatus('已取消分享。');
      return;
    }
    setStatus('分享失败：' + errorText(err), 'error');
  }

  function renderPluginList() {
    if (!opened || !currentPayload) return;
    const refs = ensureUIRefs();
    currentPluginId = null;
    refs.titleEl.textContent = '分享照片';
    refs.backBtn.hidden = true;
    setStatus('');

    const body = refs.body;
    body.replaceChildren();

    const available = getPlugins().filter(function (plugin) {
      if (!plugin.available) return true;
      try { return !!plugin.available(getFeatures()); } catch (e) { return false; }
    });

    if (available.length) {
      const list = el('div', { class: 'pm-share-list' });
      for (const plugin of available) {
        const row = el('button', { class: 'pm-share-item', type: 'button' }, [
          el('span', { class: 'pm-share-item-icon', html: plugin.icon || defaultPluginIcon() }),
          el('span', { class: 'pm-share-item-text' }, [
            el('span', { class: 'pm-share-item-name', text: plugin.name }),
            plugin.description ? el('span', { class: 'pm-share-item-desc', text: plugin.description }) : null,
          ]),
          el('span', { class: 'pm-share-chevron', 'aria-hidden': 'true', text: '›' }),
        ]);
        row.addEventListener('click', function () { activatePlugin(plugin); });
        list.append(row);
      }
      body.append(list);
    } else {
      body.append(el('p', { class: 'pm-share-empty', text: '还没有可用的平台插件，可使用下方系统分享或保存图片。' }));
    }

    const extras = [];
    // 通用插件已接管系统分享时，不再重复展示核心层的「系统分享」入口
    const hasGenericPlugin = available.some(function (plugin) { return plugin.id === 'generic'; });
    if (env.webShare && !hasGenericPlugin) {
      extras.push(actionRow('系统分享', '调用手机系统分享面板（支持时包含图片）', systemIcon(), async function () {
        try {
          setStatus('正在准备分享图片…');
          const ok = await systemShare(currentPayload);
          if (ok) setStatus('已调用系统分享。', 'success');
        } catch (err) {
          handleShareError(err);
        }
      }));
    }
    extras.push(actionRow('保存图片', '下载处理后的图片文件', downloadIcon(), function () {
      try {
        downloadPayload(currentPayload);
        setStatus('图片已保存。', 'success');
      } catch (err) {
        setStatus('保存失败：' + errorText(err), 'error');
      }
    }));

    body.append(el('div', { class: 'pm-share-divider', text: '其他方式' }));
    const extraList = el('div', { class: 'pm-share-list' });
    for (const row of extras) extraList.append(row);
    body.append(extraList);
  }

  function buildUi(plugin) {
    return {
      pluginId: plugin.id,
      payload: currentPayload,
      features: getFeatures(),
      mount: function (node) {
        ensureUIRefs().body.replaceChildren(node);
      },
      title: function (text) {
        ensureUIRefs().titleEl.textContent = text || plugin.name;
      },
      setStatus: setStatus,
      setBusy: function (busy) {
        ensureUIRefs().overlay.classList.toggle('pm-share-busy', !!busy);
      },
      toast: notify,
      close: close,
      back: renderPluginList,
      copy: function (text) { return copyText(text); },
      saveImage: function () { downloadPayload(currentPayload); return true; },
      systemShare: function () { return systemShare(currentPayload); },
      openUrl: openUrl,
      openAppSchemes: openAppSchemes,
    };
  }

  function activatePlugin(plugin) {
    if (!currentPayload) return;
    const ui = buildUi(plugin);
    let handled = false;
    if (plugin.panel) {
      try {
        handled = plugin.panel(currentPayload, ui) !== false;
      } catch (err) {
        console.error('[PhotoMagic Share] 插件面板出错', err);
        setStatus('插件出错：' + errorText(err), 'error');
        return;
      }
    }
    if (handled) {
      currentPluginId = plugin.id;
      uiRefs.backBtn.hidden = false;
      if (!uiRefs.titleEl.textContent || uiRefs.titleEl.textContent === '分享照片') {
        uiRefs.titleEl.textContent = plugin.name;
      }
      return;
    }
    directShare(plugin, ui);
  }

  async function directShare(plugin, ui) {
    if (!plugin.share) {
      ui.setStatus('该插件没有可用的分享动作。', 'warn');
      return;
    }
    ui.setBusy(true);
    try {
      const result = await plugin.share(currentPayload, ui);
      if (result === false) {
        ui.setStatus('分享未完成。', 'warn');
        return;
      }
      ui.setStatus('已分享。', 'success');
      setTimeout(function () { if (opened) close(); }, 600);
    } catch (err) {
      handleShareError(err);
    } finally {
      ui.setBusy(false);
    }
  }

  // ================= 对外入口 =================

  async function open(source, meta) {
    const refs = ensureUIRefs();

    // 立即打开面板并显示加载态，取图较慢时用户也有反馈
    if (currentPayload && currentPayload.release) currentPayload.release();
    currentPayload = null;
    opened = true;
    refs.overlay.classList.add('pm-share-open');
    refs.overlay.setAttribute('aria-hidden', 'false');
    document.body.classList.add('pm-share-lock');
    refs.previewImg.removeAttribute('src');
    refs.previewName.textContent = '正在准备图片…';
    refs.previewMeta.textContent = '';
    refs.backBtn.hidden = true;
    refs.titleEl.textContent = '分享照片';
    setStatus('');
    refs.body.replaceChildren(el('div', { class: 'pm-share-loading' }, [
      el('span', { class: 'spinner' }),
      el('p', { text: '正在准备分享图片…' }),
    ]));

    if (keyHandler) document.removeEventListener('keydown', keyHandler);
    keyHandler = function (event) {
      if (event.key === 'Escape') close();
    };
    document.addEventListener('keydown', keyHandler);

    try {
      const payload = await emitImage(source, meta || {});
      if (!opened) {
        payload.release();
        return null;
      }
      if (currentPayload && currentPayload.release) currentPayload.release();
      currentPayload = payload;
      renderPreview(payload);
      refs.body.replaceChildren(el('div', { class: 'pm-share-loading' }, [
        el('span', { class: 'spinner' }),
        el('p', { text: '正在加载分享插件…' }),
      ]));

      await loadPlugins();
      if (!opened) {
        payload.release();
        return null;
      }
      renderPluginList();
      try { refs.closeBtn.focus(); } catch (e) { /* 忽略 */ }
      return payload;
    } catch (err) {
      notify('无法准备分享图片：' + errorText(err), 'error');
      if (opened) close();
      return null;
    }
  }

  function close() {
    if (!uiRefs) return;
    opened = false;
    uiRefs.overlay.classList.remove('pm-share-open');
    uiRefs.overlay.classList.remove('pm-share-busy');
    uiRefs.overlay.setAttribute('aria-hidden', 'true');
    document.body.classList.remove('pm-share-lock');
    if (keyHandler) {
      document.removeEventListener('keydown', keyHandler);
      keyHandler = null;
    }
    currentPluginId = null;
    setStatus('');
    const refs = uiRefs;
    const payload = currentPayload;
    currentPayload = null;
    setTimeout(function () {
      // 若期间又打开了新的分享面板，则不要清掉新内容
      if (!opened) {
        try {
          refs.previewImg.removeAttribute('src');
          refs.body.replaceChildren();
        } catch (e) { /* 忽略 */ }
      }
      if (payload && payload.release) payload.release();
    }, 350);
  }

  async function shareTo(pluginId, source, meta) {
    await loadPlugins();
    const plugin = registry.get(String(pluginId));
    if (!plugin) throw new Error('没有找到分享插件: ' + pluginId);

    // 有自定义面板的插件：打开分享面板并直接进入该插件（仍可返回平台列表）
    if (plugin.panel) {
      const payload = await open(source, meta || {});
      if (!payload) throw new Error('无法准备分享图片');
      const active = getPlugins().find(function (item) { return item.id === plugin.id; });
      if (active) activatePlugin(active);
      return true;
    }

    const payload = await emitImage(source, meta || {});
    currentPayload = payload;
    const ui = buildUi(plugin);
    try {
      return await plugin.share(payload, ui);
    } finally {
      if (!opened) {
        currentPayload = null;
        payload.release();
      }
    }
  }

  global.PhotoMagicShare = {
    version: VERSION,
    // 插件
    register: register,
    unregister: unregister,
    getPlugins: getPlugins,
    loadPlugins: loadPlugins,
    // 图片抛出 / 接收
    emitImage: emitImage,
    publishImage: emitImage,
    onImage: onImage,
    // 面板与动作
    open: open,
    close: close,
    shareTo: shareTo,
    systemShare: systemShare,
    helpers: {
      fetchImageFile: fetchImageFile,
      prepareShareFile: async function (file, options) {
        const payload = { file: file, name: (file && file.name) || 'photomagic' };
        return prepareShareFile(payload, options);
      },
      canShareFiles: canShareFiles,
      copyText: copyText,
      downloadFile: downloadFile,
      openUrl: openUrl,
      openAppSchemes: openAppSchemes,
      isMobile: function () { return env.mobile; },
      isIOS: function () { return env.ios; },
      isAndroid: function () { return env.android; },
    },
  };

  // 启动时预加载插件清单（同源静态文件，加载失败不影响页面）
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { loadPlugins(); });
  } else {
    loadPlugins();
  }
})(window);
