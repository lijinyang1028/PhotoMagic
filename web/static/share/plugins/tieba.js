/*!
 * PhotoMagic 分享插件：百度贴吧
 * ============================================================
 * 目录：web/static/share/plugins/tieba.js
 *
 * 接收分享核心抛出的图片文件（payload.file），提供三种落地方式：
 *   1. 系统分享（Web Share API Level 2）——手机上把图片直接交给系统面板，
 *      在面板中选择「百度贴吧」即可带图发帖，这是最可靠的方式；
 *   2. 私有 scheme 唤起贴吧 App——先保存图片、复制文案，再唤起客户端，
 *      用户在贴吧 App 内新建帖子粘贴文案并选择刚保存的图片；
 *   3. 保存图片 / 复制文案 / 打开网页版贴吧，作为兜底手段。
 *
 * 说明：
 *   - 贴吧 App 的私有链接无法直接携带本地图片（没有可用的图片 URI 通道），
 *     因此「私有 API 唤起」只能负责打开 App，图片必须走保存或系统分享；
 *   - Web Share API 需要安全上下文（HTTPS 或 localhost），
 *     若页面以 http://局域网IP 访问，浏览器不会暴露 navigator.share。
 * ============================================================
 */
(function (global) {
  'use strict';

  const share = global.PhotoMagicShare;
  if (!share) {
    console.warn('[PhotoMagic] 分享核心未加载，百度贴吧插件已跳过');
    return;
  }

  const PLUGIN_ID = 'tieba';
  const ANDROID_PACKAGE = 'com.baidu.tieba';
  const ICON = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 11.5a8.38 8.38 0 0 1-8.5 8.5 8.5 8.5 0 0 1-7-3.5L3 20l1.5-4.5A8.5 8.5 0 1 1 21 11.5z"/><path d="M8 10h8"/><path d="M8 13.5h5"/></svg>';

  // ---------- 本地 DOM 工具 ----------
  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const key of Object.keys(attrs)) {
        const value = attrs[key];
        if (value == null) continue;
        if (key === 'class') node.className = value;
        else if (key === 'text') node.textContent = value;
        else if (key === 'hidden') node.hidden = !!value;
        else if (key.slice(0, 2) === 'on' && typeof value === 'function') {
          node.addEventListener(key.slice(2).toLowerCase(), value);
        } else {
          node.setAttribute(key, String(value));
        }
      }
    }
    const list = children == null ? [] : (Array.isArray(children) ? children : [children]);
    for (const child of list) {
      if (child == null || child === false) continue;
      node.append(child && child.nodeType ? child : document.createTextNode(String(child)));
    }
    return node;
  }

  function field(labelText, input) {
    const label = el('label', { class: 'pm-share-field' });
    label.append(
      el('span', { class: 'pm-share-field-label', text: labelText }),
      input
    );
    return label;
  }

  function errorText(err) {
    if (!err) return '未知错误';
    return err.message ? String(err.message) : String(err);
  }

  // ---------- 文案与链接 ----------
  function buildContent(title, body) {
    const subject = String(title || '').trim().slice(0, 80) || 'PhotoMagic 修图分享';
    const text = String(body || '').trim();
    return {
      title: subject,
      body: text,
      copyText: subject + '\n' + (text ? text + '\n' : ''),
    };
  }

  function webUrlFor(barName) {
    const bar = String(barName || '').trim();
    if (bar) return 'https://tieba.baidu.com/f?kw=' + encodeURIComponent(bar) + '&ie=utf-8';
    return 'https://tieba.baidu.com/';
  }

  function buildSchemes(barName, webUrl, features) {
    const schemes = [];
    if (features && features.android) {
      // Android 私有入口：优先打开贴吧 App；未安装时回落到网页版
      schemes.push(
        'intent://tieba.baidu.com/#Intent;scheme=baidutieba;package=' + ANDROID_PACKAGE +
        ';S.browser_fallback_url=' + encodeURIComponent(webUrl) + ';end'
      );
    }
    // 贴吧客户端常见自定义 scheme（iOS / Android 均可用）
    schemes.push('baidutieba://');
    schemes.push('tieba://');
    return schemes;
  }

  // ---------- 插件注册 ----------
  share.register({
    id: PLUGIN_ID,
    name: '百度贴吧',
    description: '系统分享直接带图，或保存图片后唤起贴吧 App 发帖',
    icon: ICON,
    order: 10,
    available: function () { return true; },

    /**
     * 自定义分享面板：让用户先确认贴吧名 / 标题 / 正文，再选择落地方式。
     */
    panel: function (payload, ui) {
      const baseName = String(payload.name || 'photomagic').replace(/\.[^.]+$/, '');
      const wrap = el('div', { class: 'pm-share-plugin' });
      let busy = false;

      const barInput = el('input', {
        class: 'input',
        type: 'text',
        maxlength: '30',
        placeholder: '例如：摄影（可留空）',
        autocomplete: 'off',
      });

      const titleInput = el('input', {
        class: 'input',
        type: 'text',
        maxlength: '80',
        autocomplete: 'off',
      });
      titleInput.value = 'PhotoMagic 修图｜' + baseName;

      const textInput = el('textarea', {
        class: 'input',
        rows: '3',
        maxlength: '1000',
      });
      textInput.value = '用 PhotoMagic 智能后期处理的一张照片，欢迎摄影交流～';

      function currentContent() {
        return buildContent(titleInput.value, textInput.value);
      }

      function currentBar() {
        return String(barInput.value || '').trim().slice(0, 30);
      }

      function currentWebUrl() {
        return webUrlFor(currentBar());
      }

      const actions = el('div', { class: 'pm-share-actions' });

      // 1) 系统分享（Web Share API，带图片）—— 移动端首选
      if (ui.features.webShare) {
        const systemBtn = el('button', {
          class: 'btn btn-primary btn-block',
          type: 'button',
        }, '系统分享（带图片）');

        systemBtn.addEventListener('click', async function () {
          if (busy) return;
          busy = true;
          systemBtn.disabled = true;
          try {
            ui.setStatus('正在准备可分享的图片…');
            const file = await payload.getShareFile({ maxEdge: 4096, quality: 0.92 });
            if (!share.helpers.canShareFiles(file)) {
              ui.setStatus('当前浏览器不支持「带图片」的系统分享，请使用下方的「保存图片并唤起贴吧 App」。', 'warn');
              return;
            }
            const content = currentContent();
            await navigator.share({ files: [file], title: content.title, text: content.body });
            ui.setStatus('已调起系统分享：请在系统面板中选择「百度贴吧」。', 'success');
          } catch (err) {
            if (err && err.name === 'AbortError') {
              ui.setStatus('已取消系统分享。');
              return;
            }
            ui.setStatus('系统分享失败：' + errorText(err), 'error');
          } finally {
            busy = false;
            systemBtn.disabled = false;
          }
        });

        actions.append(systemBtn);
      }

      // 2) 私有 API：保存图片 + 复制文案后唤起贴吧 App
      const appBtn = el('button', {
        class: ui.features.webShare ? 'btn btn-secondary btn-block' : 'btn btn-primary btn-block',
        type: 'button',
      }, '保存图片并唤起贴吧 App');

      appBtn.addEventListener('click', function () {
        if (busy) return;
        busy = true;
        appBtn.disabled = true;
        const content = currentContent();
        // 复制与下载都在用户点击的同步阶段触发，避免被浏览器拦截
        ui.copy(content.copyText);
        try {
          ui.saveImage();
        } catch (err) {
          busy = false;
          appBtn.disabled = false;
          ui.setStatus('保存图片失败：' + errorText(err), 'error');
          return;
        }
        ui.setStatus('图片已保存、文案已复制，正在唤起贴吧 App…');

        const schemes = buildSchemes(currentBar(), currentWebUrl(), ui.features);
        // 稍等 300ms 让下载先开始，再尝试唤起客户端
        setTimeout(function () {
          ui.openAppSchemes(schemes, currentWebUrl()).then(function (result) {
            busy = false;
            appBtn.disabled = false;
            if (result === 'opened') {
              ui.setStatus(
                '已唤起贴吧 App：新建帖子 → 粘贴文案 → 选择刚保存的图片并发布。',
                'success'
              );
            } else {
              ui.setStatus(
                '未能唤起贴吧 App（可能未安装或被浏览器拦截）。图片已保存、文案已复制，' +
                '请点击「打开网页版贴吧」手动发帖。',
                'warn'
              );
            }
          });
        }, 300);
      });
      actions.append(appBtn);

      // 3) 仅保存图片
      const saveBtn = el('button', {
        class: 'btn btn-ghost btn-block',
        type: 'button',
      }, '仅保存图片');
      saveBtn.addEventListener('click', function () {
        try {
          ui.saveImage();
          ui.setStatus('图片已保存到本地。', 'success');
        } catch (err) {
          ui.setStatus('保存失败：' + errorText(err), 'error');
        }
      });
      actions.append(saveBtn);

      // 4) 复制文案
      const copyBtn = el('button', {
        class: 'btn btn-ghost btn-block',
        type: 'button',
      }, '复制文案');
      copyBtn.addEventListener('click', async function () {
        const ok = await ui.copy(currentContent().copyText);
        ui.setStatus(
          ok ? '文案已复制，可直接粘贴到贴吧。' : '复制失败，请手动选择输入框中的文字。',
          ok ? 'success' : 'warn'
        );
      });
      actions.append(copyBtn);

      // 5) 网页版贴吧（兜底）
      const webBtn = el('button', {
        class: 'btn btn-ghost btn-block',
        type: 'button',
      }, '打开网页版贴吧');
      webBtn.addEventListener('click', function () {
        ui.openUrl(currentWebUrl());
      });
      actions.append(webBtn);

      wrap.append(
        el('div', { class: 'pm-share-fields' }, [
          field('贴吧名（可选，用于直达对应贴吧）', barInput),
          field('帖子标题', titleInput),
          field('正文', textInput),
        ]),
        actions,
        el('p', {
          class: 'pm-share-hint',
          text: '贴吧 App 的私有链接无法直接携带本地图片：优先使用「系统分享（带图片）」，' +
            '在系统面板中选择百度贴吧；若面板中没有贴吧，请用「保存图片并唤起贴吧 App」，' +
            '再在 App 内新建帖子、粘贴已复制的文案并选择刚保存的图片。',
        })
      );

      ui.mount(wrap);
      return true;
    },

    /**
     * 没有自定义面板时的兜底动作：直接走系统分享。
     */
    share: async function (payload, ui) {
      try {
        await ui.systemShare();
        return true;
      } catch (err) {
        if (err && err.name === 'AbortError') return true;
        ui.setStatus('分享失败：' + errorText(err), 'error');
        return false;
      }
    },
  });
})(window);
