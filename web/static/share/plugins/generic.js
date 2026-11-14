/*!
 * PhotoMagic 分享插件：通用分享（Web Share API）
 * ============================================================
 * 目录：web/static/share/plugins/generic.js
 *
 * 不针对某个具体平台，而是把图片 + 文案交给手机的「系统分享面板」，
 * 用户在面板里选择任意已安装的 App（微信 / QQ / 微博 / 小红书等）即可。
 *
 * 与 tieba.js 的区别：
 *   - tieba.js 优先用系统分享，并提供贴吧私有 scheme 唤起作为兜底；
 *   - 本插件只使用标准 Web Share API（Level 2 files），不做私有 scheme，
 *     Web Share 不可用时提供保存图片 / 复制文案的兜底。
 *
 * Web Share API 只在安全上下文（HTTPS 或 localhost）可用；
 * 若页面以 http://局域网IP 访问，本插件会明确提示原因。
 * ============================================================
 */
(function (global) {
  'use strict';

  const share = global.PhotoMagicShare;
  if (!share) {
    console.warn('[PhotoMagic] 分享核心未加载，通用分享插件已跳过');
    return;
  }

  const ICON = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><line x1="8.59" y1="13.51" x2="15.42" y2="17.49"/><line x1="15.41" y1="6.51" x2="8.59" y2="10.49"/></svg>';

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

  function buildContent(title, text) {
    const subject = String(title || '').trim().slice(0, 80) || 'PhotoMagic 修图分享';
    const body = String(text || '').trim().slice(0, 1000);
    return {
      title: subject,
      text: body,
      copyText: subject + '\n' + (body ? body + '\n' : ''),
    };
  }

  /**
   * 系统分享：优先带图片（Web Share Level 2），不支持时退化为文字分享。
   * @returns {Promise<'files'|'text'>}
   */
  async function shareWithSystem(payload, content) {
    if (typeof navigator.share !== 'function') {
      throw new Error('当前环境不支持 Web Share API（需要 HTTPS 或 localhost 的移动端浏览器）');
    }

    let file = null;
    try {
      file = await payload.getShareFile({ maxEdge: 4096, quality: 0.92 });
    } catch (e) {
      file = null;
    }

    if (file && share.helpers.canShareFiles(file)) {
      await navigator.share({ files: [file], title: content.title, text: content.text });
      return 'files';
    }

    await navigator.share({ title: content.title, text: content.text });
    return 'text';
  }

  // ---------- 插件注册 ----------
  share.register({
    id: 'generic',
    name: '通用分享',
    description: '通过系统分享面板发送到微信 / QQ / 微博等任意 App',
    icon: ICON,
    order: 20,
    available: function () { return true; },

    panel: function (payload, ui) {
      const wrap = el('div', { class: 'pm-share-plugin' });
      let busy = false;

      const titleInput = el('input', {
        class: 'input',
        type: 'text',
        maxlength: '80',
        autocomplete: 'off',
      });
      titleInput.value = String(payload.title || 'PhotoMagic 修图分享').slice(0, 80);

      const textInput = el('textarea', {
        class: 'input',
        rows: '3',
        maxlength: '1000',
      });
      textInput.value = String(payload.text || '用 PhotoMagic 智能后期处理的一张照片～');

      function currentContent() {
        return buildContent(titleInput.value, textInput.value);
      }

      const actions = el('div', { class: 'pm-share-actions' });
      const webShare = ui.features.webShare;

      // 环境不支持 Web Share 时的说明（例如 http://局域网IP 访问）
      if (!webShare) {
        actions.append(el('p', {
          class: 'pm-share-hint',
          text: '当前环境没有 Web Share API：请用 HTTPS 或 localhost 访问页面，' +
            '也可以保存图片后到目标 App 内手动发布。',
        }));
      }

      // 1) 系统分享（图片 + 文案）
      if (webShare) {
        const systemBtn = el('button', {
          class: 'btn btn-primary btn-block',
          type: 'button',
        }, '系统分享（图片 + 文案）');

        systemBtn.addEventListener('click', async function () {
          if (busy) return;
          busy = true;
          systemBtn.disabled = true;
          try {
            ui.setStatus('正在准备分享图片…');
            const mode = await shareWithSystem(payload, currentContent());
            ui.setStatus(
              mode === 'files'
                ? '已调起系统分享（含图片）：请在面板中选择目标 App。'
                : '当前浏览器不支持带图片的系统分享，已改为分享文字。请先保存图片再在目标 App 内发布。',
              mode === 'files' ? 'success' : 'warn'
            );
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

        // 2) 仅分享文字 / 链接
        const textBtn = el('button', {
          class: 'btn btn-secondary btn-block',
          type: 'button',
        }, '仅分享文字');
        textBtn.addEventListener('click', async function () {
          const content = currentContent();
          try {
            await navigator.share({ title: content.title, text: content.text });
            ui.setStatus('已调起系统分享（仅文字）。', 'success');
          } catch (err) {
            if (err && err.name === 'AbortError') return;
            ui.setStatus('分享失败：' + errorText(err), 'error');
          }
        });
        actions.append(textBtn);
      }

      // 3) 保存图片
      const saveBtn = el('button', {
        class: 'btn btn-ghost btn-block',
        type: 'button',
      }, '保存图片');
      saveBtn.addEventListener('click', function () {
        try {
          ui.saveImage();
          ui.setStatus('图片已保存到本地，可到目标 App 内手动发布。', 'success');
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
          ok ? '文案已复制，可直接粘贴到目标 App。' : '复制失败，请手动选择输入框中的文字。',
          ok ? 'success' : 'warn'
        );
      });
      actions.append(copyBtn);

      wrap.append(
        el('div', { class: 'pm-share-fields' }, [
          field('分享标题', titleInput),
          field('分享文案', textInput),
        ]),
        actions,
        el('p', {
          class: 'pm-share-hint',
          text: '「系统分享」会把图片和文案一起交给手机系统面板，由你选择目标 App；' +
            '若目标 App 没有出现在面板中，请先保存图片，再打开对应 App 手动发布。',
        })
      );

      ui.mount(wrap);
      return true;
    },

    // 无面板时的兜底：直接调用核心的系统分享
    share: async function (payload, ui) {
      try {
        await shareWithSystem(payload, buildContent(payload.title, payload.text));
        return true;
      } catch (err) {
        if (err && err.name === 'AbortError') return true;
        ui.setStatus('分享失败：' + errorText(err), 'error');
        return false;
      }
    },
  });
})(window);
