(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);

  const THEMES = [
    { id: 'gemini-neko', icon: '🐾', name: '紫蓝白 · 星紫猫娘', topBg: '#FFFFFF', navBg: '#FFFFFF', light: true },
    { id: 'neko-night', icon: '☾', name: '深紫蓝 · 星空夜猫', topBg: '#161938', navBg: '#161938', light: false },
    { id: 'lavender-mist', icon: '✦', name: '薰衣草 · 梦紫轻白', topBg: '#FAF8FF', navBg: '#FAF8FF', light: true },
  ];
  const THEME_STORAGE_KEY = 'robin_theme_v2';
  const CHATS_STORAGE_KEY = 'robin_chats_v1';
  const CHAT_MODEL_KEY = 'robin_chat_model';
  const CHAT_EFFORT_KEY = 'robin_chat_effort';

  let csrfToken = '';
  let overview = null;
  let currentTab = 'chat';
  let opsSubTab = 'keys';
  let selectedAccountId = null;
  let activeFlowId = null;
  let logTimer = null;
  let logLevelFilter = 'ALL';
  let uptimeTimer = null;
  let uptimeBaseSec = 0;
  let uptimeSyncAtMs = 0;
  let trafficTab = 'responses';
  let trafficEntries = [];
  let activeTrafficDetail = null;

  // Chat state
  let chats = [];
  let activeChatId = null;
  let pendingImages = []; // { dataUrl, name }
  let activeChatAbort = null;

  function getNativeInfoSafe() {
    try {
      if (window.RobinAndroid && typeof window.RobinAndroid.getNativeInfo === 'function') {
        return JSON.parse(window.RobinAndroid.getNativeInfo() || '{}');
      }
    } catch {}
    return null;
  }

  function applyTheme(themeId) {
    const found = THEMES.find((t) => t.id === themeId) || THEMES[0];
    document.documentElement.setAttribute('data-theme', found.id);
    try { localStorage.setItem(THEME_STORAGE_KEY, found.id); } catch {}
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) metaTheme.setAttribute('content', found.topBg);
    const btn = $('btnThemeSwitch');
    if (btn) {
      btn.textContent = found.icon;
      btn.title = `当前主题：${found.name}`;
    }
    if (window.RobinAndroid && typeof window.RobinAndroid.setSystemBarTheme === 'function') {
      try { window.RobinAndroid.setSystemBarTheme(found.topBg, found.navBg, found.light); } catch {}
    }
  }

  function cycleTheme() {
    const cur = document.documentElement.getAttribute('data-theme') || THEMES[0].id;
    const idx = THEMES.findIndex((t) => t.id === cur);
    const next = THEMES[(idx + 1) % THEMES.length];
    applyTheme(next.id);
    showToast('已切换主题：' + next.name);
  }

  function initTheme() {
    if (window.RobinAndroid) {
      document.documentElement.classList.add('is-android-webview');
      $('androidControlCard').hidden = false;
      $('btnEditListenAddr').hidden = false;
      $('btnPasteAndSubmitOAuth').hidden = false;
    }
    let saved = THEMES[0].id;
    try { saved = localStorage.getItem(THEME_STORAGE_KEY) || THEMES[0].id; } catch {}
    applyTheme(saved);
    if ($('btnThemeSwitch')) $('btnThemeSwitch').onclick = cycleTheme;
    if ($('btnAndroidTheme')) $('btnAndroidTheme').onclick = cycleTheme;
  }

  function showToast(msg) {
    const el = $('globalToast');
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(el._t);
    el._t = setTimeout(() => { el.hidden = true; }, 2800);
  }

  function escapeHtml(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }

  function formatLocalTime(raw) {
    if (!raw) return '-';
    const s = String(raw).trim();
    if (!s) return '-';
    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s)) return s;
    const d = new Date(s);
    if (Number.isNaN(d.getTime())) return s;
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function formatUptime(sec) {
    sec = Math.max(0, Math.floor(Number(sec || 0)));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    if (h > 0) return `${h}小时 ${m}分 ${s}秒`;
    if (m > 0) return `${m}分 ${s}秒`;
    return `${s}秒`;
  }

  function startUptimeTicker() {
    clearInterval(uptimeTimer);
    uptimeTimer = setInterval(() => {
      if (!uptimeSyncAtMs) return;
      const elapsed = Math.floor((Date.now() - uptimeSyncAtMs) / 1000);
      const el = $('ovUptime');
      if (el) el.textContent = formatUptime(uptimeBaseSec + elapsed);
    }, 1000);
  }

  async function copyText(txt, okMsg = '已复制到剪贴板') {
    const val = String(txt ?? '');
    try {
      if (window.RobinAndroid && typeof window.RobinAndroid.copyText === 'function') {
        window.RobinAndroid.copyText(val);
        showToast(okMsg);
        return;
      }
      await navigator.clipboard.writeText(val);
      showToast(okMsg);
    } catch {
      try {
        const ta = document.createElement('textarea');
        ta.value = val;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
        showToast(okMsg);
      } catch {
        showToast('剪贴板受限，请手动复制');
      }
    }
  }

  function openPromptModal({ title, message, showInput = false, defaultValue = '', okText = '确认' }) {
    return new Promise((resolve) => {
      const dlg = $('promptDialog');
      $('promptDialogTitle').textContent = title || '确认操作';
      $('promptDialogMsg').textContent = message || '';
      const inp = $('promptDialogInput');
      inp.hidden = !showInput;
      inp.value = defaultValue || '';
      $('btnPromptOk').textContent = okText;

      const cleanup = (val) => {
        dlg.close();
        $('btnPromptOk').onclick = null;
        $('btnPromptCancel').onclick = null;
        $('btnPromptClose').onclick = null;
        resolve(val);
      };
      $('btnPromptOk').onclick = () => cleanup(showInput ? inp.value : true);
      $('btnPromptCancel').onclick = () => cleanup(showInput ? null : false);
      $('btnPromptClose').onclick = () => cleanup(showInput ? null : false);
      dlg.showModal();
      if (showInput) setTimeout(() => inp.focus(), 60);
    });
  }

  async function syncCSRFToken() {
    try {
      const res = await fetch('/api/console/auth/status', { credentials: 'same-origin', cache: 'no-store' });
      const data = await res.json();
      if (data && data.authenticated && data.csrf_token) {
        csrfToken = data.csrf_token;
        return true;
      }
    } catch {}
    return false;
  }

  async function api(path, opts = {}, _retried = false) {
    const method = (opts.method || 'GET').toUpperCase();
    const headers = Object.assign({ 'Content-Type': 'application/json' }, opts.headers || {});
    if (method !== 'GET' && method !== 'HEAD') {
      if (!csrfToken && !path.startsWith('/api/console/auth/')) {
        await syncCSRFToken();
      }
      if (csrfToken) headers['X-CSRF-Token'] = csrfToken;
    }
    const res = await fetch(path, { credentials: 'same-origin', cache: 'no-store', ...opts, method, headers });
    let data = {};
    try { data = await res.json(); } catch {}
    if (data && typeof data.csrf_token === 'string' && data.csrf_token) {
      csrfToken = data.csrf_token;
    }
    if (!res.ok) {
      if (res.status === 403 && data?.error?.code === 'ROBIN_CSRF_MISMATCH' && !_retried) {
        if (await syncCSRFToken()) return api(path, opts, true);
      }
      const err = new Error(data?.error?.message || data?.error?.code || `HTTP ${res.status}`);
      err.code = data?.error?.code || 'REQUEST_FAILED';
      err.status = res.status;
      throw err;
    }
    return data;
  }

  const VALID_TABS = new Set(['chat', 'overview', 'accounts', 'models', 'ops']);

  function setOpsSubTab(sub) {
    if (sub !== 'keys' && sub !== 'settings' && sub !== 'logs') sub = 'keys';
    opsSubTab = sub;
    $('btnOpsKeys').classList.toggle('active', opsSubTab === 'keys');
    $('btnOpsSettings').classList.toggle('active', opsSubTab === 'settings');
    $('btnOpsLogs').classList.toggle('active', opsSubTab === 'logs');
    $('opsKeysPane').hidden = opsSubTab !== 'keys';
    $('opsSettingsPane').hidden = opsSubTab !== 'settings';
    $('opsLogsPane').hidden = opsSubTab !== 'logs';
    if (opsSubTab === 'logs') refreshLogs();
  }

  function switchTab(tab, fromNative = false) {
    if (tab === 'keys' || tab === 'settings' || tab === 'logs') {
      setOpsSubTab(tab);
      tab = 'ops';
    }
    if (!VALID_TABS.has(tab)) tab = 'chat';
    currentTab = tab;

    const navHighlight = (tab === 'ops' && opsSubTab === 'keys' && !window.RobinAndroid) ? 'keys' : tab;
    document.querySelectorAll('.tab-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.tab === navHighlight);
    });
    document.querySelectorAll('.tab-panel').forEach((p) => {
      const active = p.id === 'tab-' + tab;
      p.hidden = !active;
      p.classList.toggle('active', active);
    });

    $('appView').classList.toggle('is-chat-mode', tab === 'chat');

    if (!fromNative && window.RobinAndroid && typeof window.RobinAndroid.onTabChanged === 'function') {
      try { window.RobinAndroid.onTabChanged(tab); } catch {}
    }

    window.scrollTo(0, 0);
    if (tab === 'ops' && opsSubTab === 'logs') {
      refreshLogs();
    } else if (tab !== 'chat') {
      refreshOverview();
    } else {
      renderChatMessages();
    }
  }

  $('btnOpsKeys').onclick = () => setOpsSubTab('keys');
  $('btnOpsSettings').onclick = () => setOpsSubTab('settings');
  $('btnOpsLogs').onclick = () => setOpsSubTab('logs');
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.onclick = () => switchTab(btn.dataset.tab);
  });
  $('brandLink').onclick = (e) => { e.preventDefault(); switchTab('chat'); };

  async function checkAuth() {
    try {
      const status = await api('/api/console/auth/status');
      $('navVersion').textContent = 'v' + (status.version || '1.1.0');
      if (status.authenticated) {
        csrfToken = status.csrf_token || '';
        enterConsole();
      } else {
        showAuth(Boolean(status.needs_setup));
      }
    } catch {
      showAuth(false);
    }
  }

  function showAuth(needsSetup) {
    clearInterval(logTimer);
    $('authView').hidden = false;
    $('appView').hidden = true;
    $('tabBar').hidden = true;
    $('btnLogout').hidden = true;
    $('setupBox').hidden = !needsSetup;
    $('loginBox').hidden = needsSetup;
  }

  async function enterConsole() {
    $('authView').hidden = true;
    $('appView').hidden = false;
    $('tabBar').hidden = false;
    $('btnLogout').hidden = false;
    await refreshOverview();
    switchTab(currentTab, true);
    startUptimeTicker();
    clearInterval(logTimer);
    logTimer = setInterval(() => {
      if (currentTab === 'ops' && opsSubTab === 'logs' && $('logAutoRefresh').checked) {
        refreshLogs();
      }
    }, 3000);
  }

  $('setupForm').onsubmit = async (e) => {
    e.preventDefault();
    $('setupError').hidden = true;
    const p1 = $('setupPassword').value;
    const p2 = $('setupConfirm').value;
    if (p1 !== p2) {
      $('setupError').textContent = '两次输入的密码不一致';
      $('setupError').hidden = false;
      return;
    }
    try {
      const data = await api('/api/console/auth/setup', { method: 'POST', body: JSON.stringify({ password: p1 }) });
      csrfToken = data.csrf_token || '';
      $('setupPassword').value = '';
      $('setupConfirm').value = '';
      showToast('管理员密码设置成功');
      await enterConsole();
    } catch (err) {
      $('setupError').textContent = err.message;
      $('setupError').hidden = false;
    }
  };

  $('loginForm').onsubmit = async (e) => {
    e.preventDefault();
    $('loginError').hidden = true;
    try {
      const data = await api('/api/console/auth/login', { method: 'POST', body: JSON.stringify({ password: $('loginPassword').value }) });
      csrfToken = data.csrf_token || '';
      $('loginPassword').value = '';
      await enterConsole();
    } catch (err) {
      $('loginError').textContent = err.message || '密码错误';
      $('loginError').hidden = false;
    }
  };

  async function doLogout() {
    try { await api('/api/console/auth/logout', { method: 'POST' }); } catch {}
    csrfToken = '';
    showAuth(false);
  }
  $('btnLogout').onclick = doLogout;
  $('btnAndroidLogout').onclick = doLogout;

  async function refreshOverview() {
    try {
      overview = await api('/api/console/overview');
      renderAll();
    } catch (err) {
      if (err.status === 401) { checkAuth(); return; }
      showToast('刷新失败: ' + err.message);
    }
  }

  function renderAll() {
    if (!overview) return;
    renderOverview();
    renderTrafficStats(overview.traffic || null);
    refreshTrafficList();
    renderAccounts(overview.accounts || []);
    renderModels(overview.models || [], overview.settings || {});
    renderKeys(overview.api_keys || []);
    renderSettings(overview.settings || {});
    syncChatModelOptions();
    if (currentTab === 'chat') renderChatMessages();
  }

  // ==================== Built-in Gemini Chat ====================

  function loadChats() {
    try {
      const raw = localStorage.getItem(CHATS_STORAGE_KEY);
      const parsed = JSON.parse(raw || '[]');
      if (Array.isArray(parsed)) chats = parsed;
    } catch {
      chats = [];
    }
    if (chats.length === 0) {
      createNewChat(false);
    } else {
      activeChatId = chats[0].id;
    }
    try {
      const savedEff = localStorage.getItem(CHAT_EFFORT_KEY);
      if (savedEff) $('chatEffortSelect').value = savedEff;
    } catch {}
  }

  function saveChats() {
    try {
      const slim = chats.slice(0, 30).map((c) => ({
        id: c.id,
        title: c.title,
        systemPrompt: c.systemPrompt || '',
        updatedAt: c.updatedAt,
        messages: (c.messages || []).map((m) => ({
          role: m.role,
          text: m.text || '',
          imageCount: m.imageCount || (Array.isArray(m.images) ? m.images.length : 0),
        })),
      }));
      localStorage.setItem(CHATS_STORAGE_KEY, JSON.stringify(slim));
    } catch {}
  }

  function getActiveChat() {
    let c = chats.find((x) => x.id === activeChatId);
    if (!c) {
      c = createNewChat(false);
    }
    return c;
  }

  function createNewChat(render = true) {
    const id = 'c_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6);
    const prevSys = (chats[0] && chats[0].systemPrompt) || '';
    const conv = {
      id,
      title: '新对话',
      systemPrompt: prevSys,
      updatedAt: Date.now(),
      messages: [],
    };
    chats.unshift(conv);
    activeChatId = id;
    saveChats();
    if (render) renderChatMessages();
    return conv;
  }

  function syncChatModelOptions() {
    const sel = $('chatModelSelect');
    const prev = sel.value || (localStorage.getItem(CHAT_MODEL_KEY) || '');
    const activeModels = (overview?.models || []).filter((m) => !m.disabled);
    const list = activeModels.length > 0
      ? activeModels.map((m) => m.id)
      : ['gemini-auto', 'gemini-neon', 'gemini-hydrogen', 'gemini-flash-lite'];
    sel.innerHTML = list.map((id) => `<option value="${escapeHtml(id)}">${escapeHtml(id)}</option>`).join('');
    if (prev && list.includes(prev)) {
      sel.value = prev;
    } else if (list.includes('gemini-neon')) {
      sel.value = 'gemini-neon';
    }
  }

  $('chatModelSelect').onchange = () => {
    try { localStorage.setItem(CHAT_MODEL_KEY, $('chatModelSelect').value); } catch {}
  };
  $('chatEffortSelect').onchange = () => {
    try { localStorage.setItem(CHAT_EFFORT_KEY, $('chatEffortSelect').value); } catch {}
  };

  function renderMarkdown(raw) {
    const src = String(raw ?? '');
    const codeBlocks = [];
    const withPlaceholders = src.replace(/```([a-zA-Z0-9_-]*)\n?([\s\S]*?)```/g, (_, lang, code) => {
      const idx = codeBlocks.length;
      codeBlocks.push({ lang: lang || 'code', code: code.replace(/\n$/, '') });
      return `\x00CODEBLOCK_${idx}\x00`;
    });

    let html = escapeHtml(withPlaceholders);

    // Inline code
    html = html.replace(/`([^`\n]+)`/g, '<code class="inline-code">$1</code>');
    // Bold & italic
    html = html.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    html = html.replace(/\*([^*\n]+)\*/g, '<em>$1</em>');

    const lines = html.split('\n');
    const out = [];
    let inList = false;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.includes('\x00CODEBLOCK_')) {
        if (inList) { out.push('</ul>'); inList = false; }
        out.push(line);
        continue;
      }
      if (/^###\s+/.test(line)) {
        if (inList) { out.push('</ul>'); inList = false; }
        out.push('<h3>' + line.replace(/^###\s+/, '') + '</h3>');
      } else if (/^##\s+/.test(line)) {
        if (inList) { out.push('</ul>'); inList = false; }
        out.push('<h2>' + line.replace(/^##\s+/, '') + '</h2>');
      } else if (/^#\s+/.test(line)) {
        if (inList) { out.push('</ul>'); inList = false; }
        out.push('<h1>' + line.replace(/^#\s+/, '') + '</h1>');
      } else if (/^&gt;\s?/.test(line)) {
        if (inList) { out.push('</ul>'); inList = false; }
        out.push('<blockquote>' + line.replace(/^&gt;\s?/, '') + '</blockquote>');
      } else if (/^[-*]\s+/.test(line)) {
        if (!inList) { out.push('<ul>'); inList = true; }
        out.push('<li>' + line.replace(/^[-*]\s+/, '') + '</li>');
      } else if (line.trim() === '') {
        if (inList) { out.push('</ul>'); inList = false; }
      } else {
        if (inList) { out.push('</ul>'); inList = false; }
        out.push('<p>' + line + '</p>');
      }
    }
    if (inList) out.push('</ul>');

    let joined = out.join('');
    joined = joined.replace(/\x00CODEBLOCK_(\d+)\x00/g, (_, idxStr) => {
      const blk = codeBlocks[Number(idxStr)];
      if (!blk) return '';
      const enc = encodeURIComponent(blk.code);
      return `<div class="md-code-wrap"><div class="md-code-head"><span>${escapeHtml(blk.lang)}</span><button class="md-code-copy" data-copy-code="${enc}" type="button">复制代码</button></div><pre><code>${escapeHtml(blk.code)}</code></pre></div>`;
    });
    return joined || '<p></p>';
  }

  function renderChatMessages() {
    const box = $('chatMessages');
    const conv = getActiveChat();
    const msgs = conv.messages || [];

    if (msgs.length === 0) {
      const readyAccs = (overview?.accounts || []).filter((a) => a.enabled && !a.needs_reconnect).length;
      const noAccHtml = (overview && readyAccs === 0)
        ? `<div class="chat-no-acc-banner"><span>尚未添加可用 Google 账号，先授权即可对话</span><button class="btn-primary-sm" id="btnChatGoOAuth" type="button">去授权</button></div>`
        : '';
      box.innerHTML = `
        <div class="chat-welcome">
          <img src="/mascot.png" class="chat-welcome-avatar" alt="Robin">
          <h3>嗨，我是 Robin ✦ 今天想聊点什么喵？</h3>
          <p class="muted small-note">内置 Gemini 流式对话 · 支持思考模式与图片识图</p>
          <div class="chat-quick-grid">
            <button class="chat-quick-chip" data-quick="用简洁清晰的方式自我介绍一下喵~" type="button">🐾 打个招呼</button>
            <button class="chat-quick-chip" data-quick="帮我写一个 Python 异步抓取网页并保存 JSON 的脚本" type="button">✦ 写一段代码</button>
            <button class="chat-quick-chip" data-quick="把下面这段英文翻译成自然流畅的中文：Stay curious, keep building." type="button">🌐 中英翻译</button>
          </div>
          ${noAccHtml}
        </div>
      `;
      box.querySelectorAll('[data-quick]').forEach((b) => {
        b.onclick = () => {
          $('chatInput').value = b.dataset.quick;
          sendChatMessage();
        };
      });
      const goBtn = $('btnChatGoOAuth');
      if (goBtn) goBtn.onclick = () => { switchTab('accounts'); startOAuthFlow(''); };
      return;
    }

    box.innerHTML = msgs.map((m, idx) => {
      if (m.role === 'user') {
        const imgsHtml = (Array.isArray(m.images) && m.images.length > 0)
          ? `<div class="msg-imgs">${m.images.map((u) => `<img class="msg-thumb" src="${escapeHtml(u)}" alt="img">`).join('')}</div>`
          : (m.imageCount > 0 ? `<div class="small-note" style="opacity:0.85">[已附带 ${m.imageCount} 张图片]</div>` : '');
        return `<div class="msg-row user"><div class="msg-bubble">${imgsHtml}<div>${escapeHtml(m.text).replace(/\n/g, '<br>')}</div></div></div>`;
      }
      const isStreamingThis = Boolean(m.streaming);
      const bodyHtml = m.text
        ? `<div class="msg-md">${renderMarkdown(m.text)}</div>`
        : (isStreamingThis ? '<span class="typing-dot"></span>' : '<span class="muted">(空回复)</span>');
      const isLast = idx === msgs.length - 1;
      const acts = isStreamingThis ? '' : `
        <div class="msg-actions">
          <button class="msg-act-btn" data-copy-msg="${idx}" type="button">复制</button>
          ${isLast ? '<button class="msg-act-btn" id="btnRetryLast" type="button">↻ 重试</button>' : ''}
        </div>`;
      return `
        <div class="msg-row assistant">
          <img src="/mascot.png" class="msg-avatar" alt="Robin">
          <div class="msg-bubble">${bodyHtml}${acts}</div>
        </div>`;
    }).join('');

    box.querySelectorAll('[data-copy-code]').forEach((b) => {
      b.onclick = () => copyText(decodeURIComponent(b.dataset.copyCode), '已复制代码');
    });
    box.querySelectorAll('[data-copy-msg]').forEach((b) => {
      b.onclick = () => {
        const m = msgs[Number(b.dataset.copyMsg)];
        if (m) copyText(m.text, '已复制回复');
      };
    });
    const retryBtn = $('btnRetryLast');
    if (retryBtn) {
      retryBtn.onclick = () => {
        if (activeChatAbort) return;
        if (conv.messages.length > 0 && conv.messages[conv.messages.length - 1].role === 'assistant') {
          conv.messages.pop();
          streamAssistantReply(conv);
        }
      };
    }
    box.scrollTop = box.scrollHeight;
  }

  function renderAttachStrip() {
    const strip = $('chatAttachStrip');
    if (pendingImages.length === 0) {
      strip.hidden = true;
      strip.innerHTML = '';
      return;
    }
    strip.hidden = false;
    strip.innerHTML = pendingImages.map((img, i) => `
      <div class="attach-item">
        <img src="${escapeHtml(img.dataUrl)}" alt="attach">
        <button class="attach-del" data-del-img="${i}" type="button">×</button>
      </div>
    `).join('');
    strip.querySelectorAll('[data-del-img]').forEach((b) => {
      b.onclick = () => {
        pendingImages.splice(Number(b.dataset.delImg), 1);
        renderAttachStrip();
      };
    });
  }

  function resizeImageToDataURL(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = reject;
      reader.onload = () => {
        const img = new Image();
        img.onerror = reject;
        img.onload = () => {
          const maxDim = 1600;
          let w = img.width;
          let h = img.height;
          if (w > maxDim || h > maxDim) {
            if (w >= h) { h = Math.round(h * maxDim / w); w = maxDim; }
            else { w = Math.round(w * maxDim / h); h = maxDim; }
          }
          const canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(img, 0, 0, w, h);
          resolve(canvas.toDataURL('image/jpeg', 0.85));
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
  }

  $('btnChatAttach').onclick = () => $('chatImageInput').click();
  $('chatImageInput').onchange = async (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    for (const f of files) {
      if (pendingImages.length >= 6) { showToast('单条消息最多附加 6 张图片'); break; }
      try {
        const dataUrl = await resizeImageToDataURL(f);
        pendingImages.push({ dataUrl, name: f.name });
      } catch {
        showToast('读取图片失败');
      }
    }
    renderAttachStrip();
  };

  $('chatInput').oninput = () => {
    const ta = $('chatInput');
    ta.style.height = 'auto';
    ta.style.height = Math.min(120, ta.scrollHeight) + 'px';
  };
  $('chatInput').onkeydown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey && window.innerWidth > 768) {
      e.preventDefault();
      sendChatMessage();
    }
  };

  function updateSendButton(streaming) {
    const btn = $('btnChatSend');
    btn.textContent = streaming ? '■' : '✦';
    btn.title = streaming ? '停止生成' : '发送';
  }

  $('btnChatSend').onclick = () => {
    if (activeChatAbort) {
      activeChatAbort.abort();
      return;
    }
    sendChatMessage();
  };

  async function sendChatMessage() {
    if (activeChatAbort) return;
    const ta = $('chatInput');
    const text = ta.value.trim();
    if (!text && pendingImages.length === 0) return;

    const conv = getActiveChat();
    if (conv.messages.length === 0 && text) {
      conv.title = text.slice(0, 22) + (text.length > 22 ? '...' : '');
    }
    const imgs = pendingImages.map((x) => x.dataUrl);
    conv.messages.push({
      role: 'user',
      text: text || '请查看图片',
      images: imgs,
      imageCount: imgs.length,
    });
    conv.updatedAt = Date.now();
    ta.value = '';
    ta.style.height = 'auto';
    pendingImages = [];
    renderAttachStrip();
    saveChats();
    await streamAssistantReply(conv);
  }

  async function streamAssistantReply(conv) {
    const apiMessages = [];
    if (conv.systemPrompt && conv.systemPrompt.trim()) {
      apiMessages.push({ role: 'system', content: conv.systemPrompt.trim() });
    }
    for (const m of conv.messages) {
      if (m.role === 'user' && Array.isArray(m.images) && m.images.length > 0) {
        const parts = [{ type: 'text', text: m.text || '请查看图片' }];
        for (const u of m.images) {
          parts.push({ type: 'image_url', image_url: { url: u } });
        }
        apiMessages.push({ role: 'user', content: parts });
      } else {
        apiMessages.push({ role: m.role, content: m.text || '' });
      }
    }

    const assistantMsg = { role: 'assistant', text: '', streaming: true };
    conv.messages.push(assistantMsg);
    renderChatMessages();

    const controller = new AbortController();
    activeChatAbort = controller;
    updateSendButton(true);

    const payload = JSON.stringify({
      model: $('chatModelSelect').value || 'gemini-auto',
      reasoning_effort: $('chatEffortSelect').value || 'high',
      stream: true,
      user: 'robin-chat-' + conv.id,
      messages: apiMessages,
    });

    const doFetch = async () => {
      if (!csrfToken) await syncCSRFToken();
      return fetch('/api/console/chat', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': csrfToken || '',
        },
        body: payload,
      });
    };

    try {
      let res = await doFetch();
      if (res.status === 403 && await syncCSRFToken()) {
        res = await doFetch();
      }
      if (!res.ok) {
        let errTxt = `HTTP ${res.status}`;
        try {
          const j = await res.json();
          errTxt = j?.error?.message || j?.error?.code || errTxt;
        } catch {}
        throw new Error(errTxt);
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buf = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop() || '';
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line || line.startsWith(':')) continue;
          if (!line.startsWith('data:')) continue;
          const dataStr = line.slice(5).trim();
          if (dataStr === '[DONE]') continue;
          try {
            const obj = JSON.parse(dataStr);
            if (obj.error && obj.error.message) {
              throw new Error(obj.error.message);
            }
            const delta = obj?.choices?.[0]?.delta?.content;
            if (typeof delta === 'string' && delta.length > 0) {
              assistantMsg.text += delta;
              renderChatMessages();
            }
          } catch (parseErr) {
            if (parseErr instanceof SyntaxError) continue;
            throw parseErr;
          }
        }
      }
    } catch (err) {
      if (err.name === 'AbortError') {
        if (!assistantMsg.text) assistantMsg.text = '（已停止生成）';
      } else {
        assistantMsg.text = (assistantMsg.text ? assistantMsg.text + '\n\n' : '') + `⚠ 请求失败：${err.message}`;
      }
    } finally {
      assistantMsg.streaming = false;
      activeChatAbort = null;
      updateSendButton(false);
      conv.updatedAt = Date.now();
      saveChats();
      renderChatMessages();
    }
  }

  $('btnChatNew').onclick = () => {
    if (activeChatAbort) return;
    createNewChat(true);
    showToast('已开启新对话');
  };

  $('btnChatHistory').onclick = () => {
    const list = $('chatHistoryList');
    if (chats.length === 0) {
      list.innerHTML = '<div class="muted small-note">暂无历史会话</div>';
    } else {
      list.innerHTML = chats.map((c) => `
        <div class="hist-row ${c.id === activeChatId ? 'active' : ''}" data-open-chat="${escapeHtml(c.id)}">
          <div class="hist-meta">
            <div class="hist-title">${escapeHtml(c.title || '新对话')}</div>
            <div class="hist-sub">${(c.messages || []).length} 条消息</div>
          </div>
          <button class="btn-danger-sm" data-del-chat="${escapeHtml(c.id)}" type="button">删除</button>
        </div>
      `).join('');
      list.querySelectorAll('[data-open-chat]').forEach((row) => {
        row.onclick = () => {
          if (activeChatAbort) return;
          activeChatId = row.dataset.openChat;
          $('chatHistoryDialog').close();
          renderChatMessages();
        };
      });
      list.querySelectorAll('[data-del-chat]').forEach((btn) => {
        btn.onclick = (e) => {
          e.stopPropagation();
          if (activeChatAbort) return;
          chats = chats.filter((x) => x.id !== btn.dataset.delChat);
          if (chats.length === 0) createNewChat(false);
          else if (activeChatId === btn.dataset.delChat) activeChatId = chats[0].id;
          saveChats();
          $('chatHistoryDialog').close();
          renderChatMessages();
        };
      });
    }
    $('chatHistoryDialog').showModal();
  };
  $('btnCloseHistory').onclick = () => $('chatHistoryDialog').close();
  $('btnClearAllChats').onclick = async () => {
    const ok = await openPromptModal({ title: '清空历史会话', message: '确认删除全部本地对话记录？', okText: '确认清空' });
    if (!ok) return;
    chats = [];
    createNewChat(false);
    saveChats();
    $('chatHistoryDialog').close();
    renderChatMessages();
  };

  $('btnChatSystem').onclick = () => {
    const conv = getActiveChat();
    $('chatSystemInput').value = conv.systemPrompt || '';
    $('chatSystemDialog').showModal();
  };
  $('btnCloseSystemDlg').onclick = () => $('chatSystemDialog').close();
  document.querySelectorAll('[data-sys-preset]').forEach((b) => {
    b.onclick = () => { $('chatSystemInput').value = b.dataset.sysPreset; };
  });
  $('btnSaveChatSystem').onclick = () => {
    const conv = getActiveChat();
    conv.systemPrompt = $('chatSystemInput').value.trim();
    saveChats();
    $('chatSystemDialog').close();
    showToast('系统提示词已更新');
  };

  // ==================== Overview / Accounts / Models / Keys / Ops ====================

  function computeRemainingPercent(q) {
    if (!q || q.status === 'unqueried' || q.status === 'error') return null;
    if (typeof q.remaining_percent === 'number' && !Number.isNaN(q.remaining_percent)) {
      return Math.max(0, Math.min(100, q.remaining_percent));
    }
    if (Array.isArray(q.usage_rows) && q.usage_rows.length > 0) {
      const vals = [];
      for (const row of q.usage_rows) {
        if (typeof row.provider_percent === 'number' && !Number.isNaN(row.provider_percent)) {
          const ratioMode = String(row.ratio_mode || '').toLowerCase();
          const rem = (ratioMode.includes('remain') || ratioMode.includes('avail'))
            ? row.provider_percent
            : (100 - row.provider_percent);
          vals.push(Math.max(0, Math.min(100, rem)));
        }
      }
      if (vals.length > 0) return Math.min(...vals);
    }
    if (Array.isArray(q.budgets) && q.budgets.length > 0) {
      for (const b of q.budgets) {
        if (typeof b.remaining_percent === 'number' && !Number.isNaN(b.remaining_percent)) {
          return Math.max(0, Math.min(100, b.remaining_percent));
        }
      }
    }
    return null;
  }

  function firstActiveSecret() {
    const keys = (overview?.api_keys || []).filter((k) => !k.revoked && k.secret);
    return keys.length > 0 ? keys[0].secret : 'vk-请先在运维密钥页签发';
  }

  function renderOverview() {
    const accs = overview.accounts || [];
    const totalAccs = accs.length;
    const readyAccs = accs.filter((a) => a.enabled && !a.needs_reconnect).length;
    const disabledAccs = accs.filter((a) => !a.enabled).length;
    const reconnectAccs = accs.filter((a) => a.needs_reconnect).length;
    const pc = overview.prefix_cache || {};
    const q = overview.queue || {};
    const ls = overview.log_stats || {};
    const activeKeys = (overview.api_keys || []).filter((k) => !k.revoked);

    const stamp = $('heroStamp');
    stamp.textContent = readyAccs > 0 ? '运行中' : '待命中';
    stamp.className = 'chip ' + (readyAccs > 0 ? 'chip-ok' : 'chip-warn');

    $('ovListen').textContent = overview.listen_addr || '127.0.0.1:8787';
    uptimeBaseSec = Number(overview.uptime_sec || 0);
    uptimeSyncAtMs = Date.now();
    $('ovUptime').textContent = formatUptime(uptimeBaseSec);
    $('ovStartedAt').textContent = overview.started_at || '-';
    $('ovReadyRatio').textContent = `${readyAccs} / ${totalAccs}`;

    let healthPct = 0;
    if (totalAccs > 0) {
      const remSamples = accs
        .filter((a) => a.enabled && !a.needs_reconnect)
        .map((a) => computeRemainingPercent(a.quota))
        .filter((v) => v !== null);
      healthPct = remSamples.length > 0
        ? Number((remSamples.reduce((s, v) => s + v, 0) / remSamples.length).toFixed(1))
        : Math.round((readyAccs / totalAccs) * 100);
    }
    $('ovHealthPct').textContent = `${healthPct}%`;
    $('ovHealthBar').style.width = `${Math.max(0, Math.min(100, healthPct))}%`;

    const maxConc = Math.max(1, Number(q.max_concurrent || 12));
    const activeConc = Number(q.active || 0);
    $('ovConcText').textContent = `${activeConc} / ${maxConc}`;
    $('ovConcBar').style.width = `${Math.min(100, Math.round((activeConc / maxConc) * 100))}%`;
    $('ovQueueSub').textContent = String(q.queued || 0);
    $('ovDisabledCount').textContent = String(disabledAccs);
    $('ovReconnectCount').textContent = String(reconnectAccs);

    $('ovTodayRequests').textContent = String(overview.today_requests || 0);
    $('ovTotalRequests').textContent = String(overview.total_requests || 0);
    $('ovModels').textContent = String(overview.active_model_cnt || 0);
    $('ovAuthState').textContent = activeKeys.length > 0 ? `已开启 ${activeKeys.length} 把密钥` : '未开启密钥鉴权';

    const savedKB = Math.round((pc.saved_wire_bytes || 0) / 1024);
    $('ovCache').textContent = pc.enabled ? `缓存命中 ${pc.hits || 0} · 省 ${savedKB} KB` : '前缀缓存已关闭';
    const proxyUrl = (overview.settings && overview.settings.outbound_proxy) || '';
    $('ovProxy').textContent = overview.effective_proxy || (proxyUrl ? proxyUrl : '直连');

    $('ovErrCnt').textContent = String(ls.error_count || 0);
    $('ovWarnCnt').textContent = String(ls.warn_count || 0);

    const qList = $('quotaEventList');
    const qEvents = overview.quota_history || [];
    if (qEvents.length === 0) {
      qList.innerHTML = '<div class="qe-row"><span>暂无配额变动记录，请在「账号」页授权或刷新。</span></div>';
    } else {
      qList.innerHTML = qEvents.slice(0, 6).map((ev) => `
        <div class="qe-row ${ev.abnormal ? 'abnormal' : ''}">
          <span><strong>${escapeHtml(ev.email || ev.account_id)}</strong> · ${escapeHtml(ev.summary)}</span>
          <span class="muted">${escapeHtml(ev.at)}</span>
        </div>
      `).join('');
    }

    const nativeInfo = getNativeInfoSafe();
    const lanBanner = $('lanBanner');
    if (nativeInfo && nativeInfo.lanEnabled && nativeInfo.lanIp) {
      const lanV1 = `http://${nativeInfo.lanIp}:${nativeInfo.port}/v1`;
      lanBanner.hidden = false;
      lanBanner.innerHTML = `<span>局域网：<strong>${escapeHtml(lanV1)}</strong></span><button class="btn-primary-sm" id="btnCopyLan" type="button">复制</button>`;
      $('btnCopyLan').onclick = () => copyText(lanV1, '已复制局域网 /v1 地址');
    } else {
      lanBanner.hidden = true;
    }

    if (nativeInfo) {
      $('androidNetBadge').textContent = nativeInfo.displayAddress || `${nativeInfo.host}:${nativeInfo.port}`;
      $('androidInfoLine').textContent = `自启: ${nativeInfo.autoStart ? '开' : '关'} · 崩溃重启: ${nativeInfo.autoRestart ? '开' : '关'} · 唤醒锁: ${nativeInfo.wakeLock ? '开' : '关'}`;
      if (document.activeElement !== $('androidHostInput')) {
        $('androidHostInput').value = nativeInfo.host || '127.0.0.1';
      }
      if (document.activeElement !== $('androidPortInput')) {
        $('androidPortInput').value = String(nativeInfo.port || 8787);
      }
      const lanBtn = $('btnAndroidLanPreset');
      if (nativeInfo.lanIp) {
        lanBtn.hidden = false;
        lanBtn.textContent = nativeInfo.lanIp + ' (Wi-Fi)';
        lanBtn.onclick = () => { $('androidHostInput').value = nativeInfo.lanIp; };
      } else {
        lanBtn.hidden = true;
      }
    }
  }

  // ==================== Local Traffic Logs (2000MB) & Cached Replay ====================

  function fmtMB(bytes) {
    const mb = Number(bytes || 0) / (1024 * 1024);
    if (mb > 0 && mb < 0.01) return '<0.01';
    return mb.toFixed(mb >= 100 ? 0 : 2);
  }

  function renderTrafficStats(st) {
    if (!st) return;
    const maxReqMB = Math.round((st.requests_max_bytes || (2000 * 1024 * 1024)) / (1024 * 1024));
    const maxRespMB = Math.round((st.responses_max_bytes || (2000 * 1024 * 1024)) / (1024 * 1024));
    $('reqLogCount').textContent = String(st.requests_count || 0);
    $('reqLogSize').textContent = `${fmtMB(st.requests_bytes)} / ${maxReqMB} MB`;
    $('reqLogBar').style.width = `${Math.min(100, ((st.requests_bytes || 0) / (st.requests_max_bytes || 1)) * 100)}%`;

    $('respLogCount').textContent = String(st.responses_count || 0);
    $('respLogSize').textContent = `${fmtMB(st.responses_bytes)} / ${maxRespMB} MB`;
    $('respLogBar').style.width = `${Math.min(100, ((st.responses_bytes || 0) / (st.responses_max_bytes || 1)) * 100)}%`;

    $('chkAutoRecover').checked = Boolean(st.auto_recover_disconnect);
    $('chkReplaySame').checked = Boolean(st.replay_same_request);

    const banner = $('replayPinnedBanner');
    if (st.pinned) {
      banner.hidden = false;
      $('replayPinnedText').textContent = `✦ 下次回复将直接返回缓存（不请求 Gemini）：${st.pinned.model || ''} · ${st.pinned.preview || st.pinned.id}`;
    } else {
      banner.hidden = true;
    }
  }

  async function refreshTrafficList() {
    try {
      const q = encodeURIComponent(($('trafficSearchInput')?.value || '').trim());
      const ep = trafficTab === 'requests' ? '/api/console/traffic/requests' : '/api/console/traffic/responses';
      const res = await api(`${ep}?limit=60&q=${q}`);
      trafficEntries = res.entries || [];
      if (res.stats) renderTrafficStats(res.stats);
      renderTrafficItems();
    } catch {}
  }

  function renderTrafficItems() {
    const box = $('trafficList');
    if (!box) return;
    if (trafficEntries.length === 0) {
      box.innerHTML = `<div class="muted small-note" style="padding:10px 4px;">暂无${trafficTab === 'requests' ? '请求' : '调用响应'}日志。</div>`;
      return;
    }
    box.innerHTML = trafficEntries.map((it) => {
      const sizeKB = Math.max(1, Math.round((it.bytes || 0) / 1024));
      const badges = [
        `<span class="chip">${escapeHtml(it.model || '-')}</span>`,
        it.client_disconnected ? '<span class="chip chip-warn">⚠ 断连兜底</span>' : '',
        it.error ? '<span class="chip chip-err">失败</span>' : '',
      ].filter(Boolean).join('');
      const pinBtn = (trafficTab === 'responses' && !it.error && it.bytes > 0)
        ? `<button class="btn-primary-sm" data-pin-resp="${escapeHtml(it.id)}" type="button">设为下次回复</button>`
        : '';
      return `
        <article class="traffic-item">
          <div class="traffic-item-head">
            <div class="chip-group">${badges}</div>
            <span class="muted" style="font-size:11px">${escapeHtml(it.time || '')}</span>
          </div>
          <div class="traffic-item-preview">${escapeHtml(it.preview || '(无文本预览)')}</div>
          <div class="traffic-item-foot">
            <span>${escapeHtml(it.owner || it.endpoint || '')} · ${sizeKB} KB${it.duration_ms ? ` · ${it.duration_ms}ms` : ''}</span>
            <div class="row-gap">
              ${pinBtn}
              <button class="btn-outline-sm" data-view-traffic="${escapeHtml(it.id)}" type="button">查看</button>
            </div>
          </div>
        </article>
      `;
    }).join('');

    box.querySelectorAll('[data-pin-resp]').forEach((b) => {
      b.onclick = async () => {
        try {
          const res = await api('/api/console/traffic/replay/pin', {
            method: 'POST',
            body: JSON.stringify({ id: b.dataset.pinResp }),
          });
          if (res.stats) renderTrafficStats(res.stats);
          showToast('已设为下次酒馆回复（不请求 Gemini）');
        } catch (err) { showToast('设置失败: ' + err.message); }
      };
    });

    box.querySelectorAll('[data-view-traffic]').forEach((b) => {
      b.onclick = async () => {
        try {
          const ep = trafficTab === 'requests' ? '/api/console/traffic/requests/' : '/api/console/traffic/responses/';
          const detail = await api(ep + encodeURIComponent(b.dataset.viewTraffic));
          activeTrafficDetail = { type: trafficTab, data: detail };
          $('trafficDetailTitle').textContent = trafficTab === 'requests' ? '请求日志详情' : '调用响应日志详情';
          $('trafficDetailMeta').textContent = `${detail.time || ''} · ${detail.model || ''} · ${detail.owner || detail.endpoint || ''}`;
          if (trafficTab === 'requests') {
            let pretty = detail.body || '';
            try { pretty = JSON.stringify(JSON.parse(pretty), null, 2); } catch {}
            $('trafficDetailBody').textContent = pretty;
            $('btnTrafficDetailPin').hidden = true;
          } else {
            $('trafficDetailBody').textContent = detail.error ? ('ERROR: ' + detail.error + '\n\n' + (detail.text || '')) : (detail.text || '');
            $('btnTrafficDetailPin').hidden = Boolean(detail.error || !detail.text);
          }
          $('trafficDetailDialog').showModal();
        } catch (err) { showToast('读取详情失败: ' + err.message); }
      };
    });
  }

  $('btnTrafficResp').onclick = () => {
    trafficTab = 'responses';
    $('btnTrafficResp').classList.add('active');
    $('btnTrafficReq').classList.remove('active');
    refreshTrafficList();
  };
  $('btnTrafficReq').onclick = () => {
    trafficTab = 'requests';
    $('btnTrafficReq').classList.add('active');
    $('btnTrafficResp').classList.remove('active');
    refreshTrafficList();
  };
  $('btnRefreshTraffic').onclick = refreshTrafficList;
  $('trafficSearchInput').oninput = refreshTrafficList;

  $('btnPinLatestResp').onclick = async () => {
    try {
      const res = await api('/api/console/traffic/replay/pin', { method: 'POST', body: JSON.stringify({}) });
      if (res.stats) renderTrafficStats(res.stats);
      showToast('已将最近响应设为下次回复（不请求 Gemini）');
    } catch (err) { showToast('指定失败: ' + err.message); }
  };
  $('btnClearPinned').onclick = async () => {
    try {
      const res = await api('/api/console/traffic/replay/pin', { method: 'DELETE' });
      if (res.stats) renderTrafficStats(res.stats);
      showToast('已取消缓存回复');
    } catch (err) { showToast('取消失败: ' + err.message); }
  };

  async function saveReplayOpts() {
    try {
      const res = await api('/api/console/traffic/replay/options', {
        method: 'PATCH',
        body: JSON.stringify({
          auto_recover_disconnect: $('chkAutoRecover').checked,
          replay_same_request: $('chkReplaySame').checked,
        }),
      });
      if (res.stats) renderTrafficStats(res.stats);
      showToast('回放策略已更新');
    } catch (err) { showToast('更新失败: ' + err.message); }
  }
  $('chkAutoRecover').onchange = saveReplayOpts;
  $('chkReplaySame').onchange = saveReplayOpts;

  $('btnClearReqLogs').onclick = async () => {
    const ok = await openPromptModal({ title: '清空请求日志', message: '确认永久清空所有本地请求日志？', okText: '确认清空' });
    if (!ok) return;
    try {
      const res = await api('/api/console/traffic/requests', { method: 'DELETE' });
      if (res.stats) renderTrafficStats(res.stats);
      if (trafficTab === 'requests') await refreshTrafficList();
      showToast('已清空请求日志');
    } catch (err) { showToast('清空失败: ' + err.message); }
  };

  $('btnClearRespLogs').onclick = async () => {
    const ok = await openPromptModal({ title: '清空调用响应日志', message: '确认永久清空所有本地调用响应日志？', okText: '确认清空' });
    if (!ok) return;
    try {
      const res = await api('/api/console/traffic/responses', { method: 'DELETE' });
      if (res.stats) renderTrafficStats(res.stats);
      if (trafficTab === 'responses') await refreshTrafficList();
      showToast('已清空调用响应日志');
    } catch (err) { showToast('清空失败: ' + err.message); }
  };

  $('btnCloseTrafficDetail').onclick = () => $('trafficDetailDialog').close();
  $('btnTrafficDetailCopy').onclick = () => copyText($('trafficDetailBody').textContent, '已复制全文');
  $('btnTrafficDetailPin').onclick = async () => {
    if (!activeTrafficDetail || !activeTrafficDetail.data?.id) return;
    try {
      const res = await api('/api/console/traffic/replay/pin', {
        method: 'POST',
        body: JSON.stringify({ id: activeTrafficDetail.data.id }),
      });
      if (res.stats) renderTrafficStats(res.stats);
      $('trafficDetailDialog').close();
      showToast('已设为下次回复（不请求 Gemini）');
    } catch (err) { showToast('设置失败: ' + err.message); }
  };

  $('btnOverviewRefresh').onclick = refreshOverview;
  $('btnOverviewGoOAuth').onclick = () => { switchTab('accounts'); startOAuthFlow(''); };

  function tierLabel(sub) {
    const t = (sub && sub.tier) ? String(sub.tier).toLowerCase() : 'unknown';
    const map = { free: '免费版', plus: 'Plus', pro: 'Pro', ultra: 'Ultra', ultra_pro: 'Ultra Pro', unknown: '未检测' };
    return map[t] || t.toUpperCase();
  }

  function quotaSummary(q) {
    if (!q || q.status === 'unqueried') return '未探测';
    if (q.status === 'error') return '异常: ' + (q.error_code || '失败');
    if (Array.isArray(q.usage_rows) && q.usage_rows.length > 0) {
      const row = q.usage_rows[0];
      return typeof row.provider_percent === 'number' ? `已用 ${row.provider_percent.toFixed(1)}%` : '已同步';
    }
    if (typeof q.remaining_percent === 'number') return `剩余 ${q.remaining_percent.toFixed(1)}%`;
    return q.status;
  }

  function renderQuotaBody(acc) {
    const q = acc.quota || {};
    const parts = [];
    const rows = Array.isArray(q.usage_rows) ? q.usage_rows : [];
    if (rows.length === 0) {
      const rem = computeRemainingPercent(q);
      parts.push(`<div class="qm-row"><div class="qm-row-top"><strong>总体配额</strong><strong>${rem !== null ? `剩余 ${rem.toFixed(1)}%` : escapeHtml(quotaSummary(q))}</strong></div></div>`);
    } else {
      for (const row of rows) {
        const used = typeof row.provider_percent === 'number' ? row.provider_percent : null;
        const ratioMode = String(row.ratio_mode || '').toLowerCase();
        const rem = used !== null ? ((ratioMode.includes('remain') || ratioMode.includes('avail')) ? used : Math.max(0, 100 - used)) : null;
        const pctWidth = rem !== null ? Math.max(0, Math.min(100, rem)) : 0;
        const resetText = row.provider_timestamp ? `重置：${formatLocalTime(row.provider_timestamp)}` : '';
        parts.push(`<div class="qm-row">
          <div class="qm-row-top"><strong>${escapeHtml(row.label || '配额窗口')}</strong><strong>${rem !== null ? `剩余 ${rem.toFixed(1)}%` : '已同步'}</strong></div>
          <div class="progress-track"><div class="progress-fill ${rem !== null && rem < 20 ? 'warn' : ''}" style="width:${pctWidth}%"></div></div>
          ${resetText ? `<div class="muted small-note">${escapeHtml(resetText)}</div>` : ''}
        </div>`);
      }
    }
    const msEntries = Object.entries(acc.model_states || {});
    if (msEntries.length > 0) {
      const stateLabel = (st) => st === 'verified' ? '可用' : (st === 'rejected' ? '受限' : '未验证');
      parts.push('<div class="qm-model-grid">' + msEntries.map(([mid, info]) => `
        <div class="qm-model-chip"><span>${escapeHtml(mid)}</span><strong>${stateLabel(info.state)}</strong></div>
      `).join('') + '</div>');
    }
    $('quotaModalBody').innerHTML = parts.join('');
  }

  function openAccountSheet(acc) {
    if (!acc) return;
    selectedAccountId = acc.id;
    $('sheetAccEmail').textContent = acc.email || acc.id;
    $('sheetAccSub').textContent = `${tierLabel(acc.subscription)} · 更新于 ${formatLocalTime(acc.updated_at)}`;
    $('editLabelInput').value = acc.label || '';
    $('btnToggleEnable').textContent = acc.enabled ? '停用账号' : '启用账号';
    $('testOutput').hidden = true;
    renderQuotaBody(acc);
    if (!$('accountSheetDialog').open) $('accountSheetDialog').showModal();
  }

  $('btnCloseAccSheet').onclick = () => $('accountSheetDialog').close();

  function renderAccounts(accs) {
    if (selectedAccountId && !accs.some((a) => a.id === selectedAccountId)) selectedAccountId = null;
    const grid = $('accountGrid');
    grid.innerHTML = '';
    $('emptyAccounts').hidden = accs.length > 0;
    const runtimeMap = (overview && overview.runtime) || {};

    accs.forEach((acc) => {
      const card = document.createElement('article');
      card.className = 'acc-card' + (acc.id === selectedAccountId ? ' active' : '');
      const remPct = computeRemainingPercent(acc.quota);
      const remText = remPct !== null ? `${remPct.toFixed(1)}%` : '未探测';
      const tokText = acc.needs_reconnect ? '需重登' : (acc.has_refresh ? '自动续期' : '无刷新');
      const rt = runtimeMap[acc.id] || {};
      const inFlight = Number(rt.in_flight || 0);
      const dotClass = acc.needs_reconnect ? 'err' : (acc.enabled ? '' : 'paused');

      card.innerHTML = `
        <div class="acc-top">
          <div class="acc-email-wrap">
            <span class="acc-dot ${dotClass}"></span>
            <h3 class="acc-email">${escapeHtml(acc.email || acc.id)}</h3>
          </div>
          <span class="chip ${acc.needs_reconnect ? 'chip-err' : (acc.enabled ? 'chip-ok' : '')}">${escapeHtml(tierLabel(acc.subscription))}</span>
        </div>
        <div class="acc-metrics">
          <div class="metric-box"><span>剩余额度</span><strong>${escapeHtml(remText)}</strong></div>
          <div class="metric-box"><span>凭据</span><strong>${escapeHtml(tokText)}</strong></div>
          <div class="metric-box"><span>并发</span><strong>${inFlight}/2</strong></div>
        </div>
        <div class="acc-foot">
          <span>备注: ${escapeHtml(acc.label || '无')}</span>
          <span>点击管理 ›</span>
        </div>
        ${acc.needs_reconnect ? '<div class="acc-alert">⚠ 登录凭据已失效，请点击卡片重新授权</div>' : ''}
      `;
      card.onclick = () => openAccountSheet(acc);
      grid.appendChild(card);
    });

    if ($('accountSheetDialog').open && selectedAccountId) {
      const cur = accs.find((a) => a.id === selectedAccountId);
      if (cur) openAccountSheet(cur);
      else $('accountSheetDialog').close();
    }
  }

  function renderModels(models, settings) {
    const grid = $('modelGrid');
    const hasModels = Array.isArray(models) && models.length > 0;
    $('emptyModels').hidden = hasModels;
    $('aliasPanel').hidden = !hasModels;
    if (!hasModels) { grid.innerHTML = ''; return; }

    const disabledSet = new Set(settings.disabled_models || []);
    grid.innerHTML = models.map((m) => `
      <article class="model-card ${m.disabled ? 'is-disabled' : ''}">
        <div class="model-head">
          <span class="model-id">${escapeHtml(m.id)}</span>
          <div class="row-gap">
            <button class="btn-outline-sm" data-copy-model="${escapeHtml(m.id)}" type="button">复制</button>
            ${!m.alias_of ? `<button class="btn-outline-sm" data-toggle-model="${escapeHtml(m.id)}" type="button">${m.disabled ? '启用' : '禁用'}</button>` : ''}
          </div>
        </div>
        <div class="chip-group">
          <span class="chip">${Math.round((m.context_window || 128000) / 1000)}K</span>
          <span class="chip chip-ok">可用账号 ${m.eligible_accounts}</span>
          ${m.reasoning ? '<span class="chip">思考</span>' : ''}
          ${m.alias_of ? `<span class="chip chip-warn">别名→${escapeHtml(m.alias_of)}</span>` : ''}
        </div>
      </article>
    `).join('');

    grid.querySelectorAll('[data-copy-model]').forEach((b) => {
      b.onclick = () => copyText(b.dataset.copyModel, '已复制模型 ID');
    });
    grid.querySelectorAll('[data-toggle-model]').forEach((b) => {
      b.onclick = async () => {
        const id = b.dataset.toggleModel;
        const next = new Set(disabledSet);
        if (next.has(id)) next.delete(id); else next.add(id);
        try {
          await api('/api/console/models/rules', { method: 'PATCH', body: JSON.stringify({ disabled_models: Array.from(next) }) });
          showToast(next.has(id) ? `已禁用 ${id}` : `已启用 ${id}`);
          await refreshOverview();
        } catch (err) { showToast('更新失败: ' + err.message); }
      };
    });

    const baseModels = models.filter((m) => !m.alias_of);
    $('aliasToSelect').innerHTML = baseModels.map((m) => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.id)}</option>`).join('');

    const aliases = settings.model_aliases || {};
    const entries = Object.entries(aliases);
    $('aliasList').innerHTML = entries.length === 0
      ? '<span class="muted small-note">暂未配置自定义别名。</span>'
      : entries.map(([from, to]) => `<span class="alias-chip"><strong>${escapeHtml(from)}</strong> → ${escapeHtml(to)} <button data-del-alias="${escapeHtml(from)}" type="button">×</button></span>`).join('');
    $('aliasList').querySelectorAll('[data-del-alias]').forEach((btn) => {
      btn.onclick = async () => {
        const next = Object.assign({}, aliases);
        delete next[btn.dataset.delAlias];
        try {
          await api('/api/console/models/rules', { method: 'PATCH', body: JSON.stringify({ model_aliases: next }) });
          showToast('已删除别名');
          await refreshOverview();
        } catch (err) { showToast('删除失败: ' + err.message); }
      };
    });
  }

  $('btnModelsGoAccounts').onclick = () => switchTab('accounts');
  $('btnRefreshModels').onclick = async () => {
    try {
      const res = await api('/api/console/models/refresh', { method: 'POST' });
      showToast(`刷新完成，可用模型 ${(res.models || []).length} 个`);
      await refreshOverview();
    } catch (err) { showToast('刷新失败: ' + err.message); }
  };
  $('btnAddAlias').onclick = async () => {
    const from = $('aliasFromInput').value.trim();
    const to = $('aliasToSelect').value;
    if (!from) { showToast('请输入别名'); return; }
    const next = Object.assign({}, overview?.settings?.model_aliases || {});
    next[from] = to;
    try {
      await api('/api/console/models/rules', { method: 'PATCH', body: JSON.stringify({ model_aliases: next }) });
      $('aliasFromInput').value = '';
      showToast(`已添加别名 ${from} → ${to}`);
      await refreshOverview();
    } catch (err) { showToast('添加失败: ' + err.message); }
  };

  function renderKeys(keys) {
    const list = $('keysList');
    list.innerHTML = '';
    if (keys.length === 0) {
      list.innerHTML = '<div class="empty-card"><div class="empty-title">暂无 API 密钥</div><p class="muted">可在上方输入备注并点击「签发密钥」创建 vk-... 令牌。</p></div>';
      return;
    }
    for (const k of keys) {
      const el = document.createElement('div');
      el.className = 'key-card';
      el.innerHTML = `
        <div class="key-head">
          <strong>${escapeHtml(k.name)}</strong>
          <span class="chip ${k.revoked ? 'chip-err' : 'chip-ok'}">${k.revoked ? '已停用' : '已启用'}</span>
        </div>
        <div class="key-prefix">${escapeHtml(k.prefix)}</div>
        <div class="key-meta">创建: ${escapeHtml(formatLocalTime(k.created_at))} · 最近: ${k.last_used_at ? escapeHtml(formatLocalTime(k.last_used_at)) : '尚未使用'}</div>
        <div class="btn-wrap" style="margin-top:10px">
          <button class="btn-primary-sm" data-copy-key="${escapeHtml(k.id)}" type="button">复制密钥</button>
          <button class="btn-outline-sm" data-rename="${escapeHtml(k.id)}" type="button">改备注</button>
          <button class="btn-outline-sm" data-toggle="${escapeHtml(k.id)}" type="button">${k.revoked ? '启用' : '停用'}</button>
          <button class="btn-danger-sm" data-del="${escapeHtml(k.id)}" type="button">删除</button>
        </div>
      `;
      el.querySelector('[data-copy-key]').onclick = () => k.secret ? copyText(k.secret, '已复制密钥') : showToast('旧密钥无明文，请重新签发');
      el.querySelector('[data-rename]').onclick = async () => {
        const nextName = await openPromptModal({ title: '修改密钥备注', message: '输入新的备注名：', showInput: true, defaultValue: k.name });
        if (!nextName || nextName.trim() === k.name) return;
        try {
          await api('/api/console/keys/' + encodeURIComponent(k.id), { method: 'PATCH', body: JSON.stringify({ name: nextName.trim() }) });
          showToast('备注已更新');
          await refreshOverview();
        } catch (err) { showToast('更新失败: ' + err.message); }
      };
      el.querySelector('[data-toggle]').onclick = async () => {
        try {
          await api('/api/console/keys/' + encodeURIComponent(k.id), { method: 'PATCH', body: JSON.stringify({ enabled: Boolean(k.revoked) }) });
          showToast(k.revoked ? '密钥已启用' : '密钥已停用');
          await refreshOverview();
        } catch (err) { showToast('操作失败: ' + err.message); }
      };
      el.querySelector('[data-del]').onclick = async () => {
        const ok = await openPromptModal({ title: '删除密钥', message: `确认永久删除密钥 "${k.name}"？`, okText: '确认删除' });
        if (!ok) return;
        try {
          await api('/api/console/keys/' + encodeURIComponent(k.id), { method: 'DELETE' });
          showToast('密钥已删除');
          await refreshOverview();
        } catch (err) { showToast('删除失败: ' + err.message); }
      };
      list.appendChild(el);
    }
  }

  function renderSettings(s) {
    $('setPrefixCache').checked = Boolean(s.prefix_cache_enabled);
    $('setMaxConc').value = s.max_concurrent ?? 12;
    $('setQueueWait').value = s.queue_wait_ms ?? 0;
    $('setQueuePending').value = s.queue_max_pending ?? 16;
    $('setBackoff').value = s.downgrade_backoff_retries ?? 0;
    $('setMaxImages').value = s.max_request_images ?? 24;
    $('setLogLevel').value = s.log_level || 'info';
    $('setProxy').value = s.outbound_proxy || '';
    const pc = overview.prefix_cache || {};
    const savedKB = Math.round((pc.saved_wire_bytes || 0) / 1024);
    $('cacheStatsNote').textContent = `命中 ${pc.hits || 0} 次 · 缓存 ${pc.entries || 0}/${pc.max_entries || 160} · 节省 ${savedKB} KB`;
  }

  async function refreshLogs() {
    try {
      const q = encodeURIComponent($('logSearchInput').value.trim());
      const res = await api(`/api/console/logs?level=${encodeURIComponent(logLevelFilter)}&q=${q}&limit=250`);
      const entries = res.entries || [];
      const term = $('logTerminal');
      if (entries.length === 0) {
        term.innerHTML = '<div class="muted">暂无符合条件的运行日志。</div>';
        return;
      }
      term.innerHTML = entries.map((e) => `
        <div class="log-line">
          <span class="muted">${escapeHtml(e.time)}</span>
          <span class="log-lvl-${escapeHtml(e.level)}">[${escapeHtml(e.level)}]</span>
          <span class="log-mod">[${escapeHtml(e.module)}]</span>
          <span>${escapeHtml(e.message)}</span>
        </div>
      `).join('');
      term.scrollTop = term.scrollHeight;
    } catch (err) {
      if (err.status === 401) checkAuth();
    }
  }

  document.querySelectorAll('.lvl-btn').forEach((btn) => {
    btn.onclick = () => {
      logLevelFilter = btn.dataset.level;
      document.querySelectorAll('.lvl-btn').forEach((b) => b.classList.toggle('active', b === btn));
      refreshLogs();
    };
  });
  $('logSearchInput').oninput = () => refreshLogs();
  $('btnRefreshLogs').onclick = () => refreshLogs();
  $('btnClearLogs').onclick = async () => {
    try {
      await api('/api/console/logs', { method: 'DELETE' });
      showToast('运行日志已清空');
      await refreshLogs();
    } catch (err) { showToast('清空失败: ' + err.message); }
  };

  $('btnRefreshAllAccounts').onclick = async () => {
    const btn = $('btnRefreshAllAccounts');
    btn.disabled = true;
    try {
      const res = await api('/api/console/accounts/refresh-all', { method: 'POST' });
      showToast(`刷新完成：成功 ${res.success} / ${res.total}`);
      await refreshOverview();
    } catch (err) { showToast('刷新失败：' + err.message); }
    finally { btn.disabled = false; }
  };

  $('btnSaveLabel').onclick = async () => {
    if (!selectedAccountId) return;
    try {
      await api('/api/console/accounts/' + encodeURIComponent(selectedAccountId), { method: 'PATCH', body: JSON.stringify({ label: $('editLabelInput').value }) });
      showToast('备注已更新');
      await refreshOverview();
    } catch (err) { showToast('保存失败: ' + err.message); }
  };

  $('btnToggleEnable').onclick = async () => {
    const acc = (overview?.accounts || []).find((a) => a.id === selectedAccountId);
    if (!acc) return;
    try {
      await api('/api/console/accounts/' + encodeURIComponent(acc.id), { method: 'PATCH', body: JSON.stringify({ enabled: !acc.enabled }) });
      showToast(acc.enabled ? '账号已停用' : '账号已启用');
      await refreshOverview();
    } catch (err) { showToast('切换失败: ' + err.message); }
  };

  $('btnRefreshAccount').onclick = async () => {
    if (!selectedAccountId) return;
    try {
      await api('/api/console/accounts/' + encodeURIComponent(selectedAccountId) + '/refresh', { method: 'POST' });
      showToast('额度探测完成');
      await refreshOverview();
    } catch (err) { showToast('探测失败: ' + err.message); }
  };

  $('btnAcceptTerms').onclick = async () => {
    if (!selectedAccountId) return;
    try {
      await api('/api/console/accounts/' + encodeURIComponent(selectedAccountId) + '/terms', { method: 'POST' });
      showToast('服务条款已确认');
      await refreshOverview();
    } catch (err) { showToast('条款确认失败: ' + err.message); }
  };

  $('btnRunTest').onclick = async () => {
    if (!selectedAccountId) return;
    const out = $('testOutput');
    out.hidden = false;
    out.textContent = '正在发送对话探测请求...';
    try {
      const res = await api('/api/console/accounts/' + encodeURIComponent(selectedAccountId) + '/test', {
        method: 'POST',
        body: JSON.stringify({ model: $('testModelSelect').value, prompt: $('testPromptInput').value || 'Reply with OK.' }),
      });
      out.textContent = `[${res.model}] ${res.text}`;
      await refreshOverview();
    } catch (err) { out.textContent = `FAILED (${err.code}): ${err.message}`; }
  };

  $('btnDeleteAccount').onclick = async () => {
    if (!selectedAccountId) return;
    const ok = await openPromptModal({ title: '删除账号', message: '确认永久删除该 Google 账号？', okText: '确认删除' });
    if (!ok) return;
    try {
      await api('/api/console/accounts/' + encodeURIComponent(selectedAccountId), { method: 'DELETE' });
      selectedAccountId = null;
      $('accountSheetDialog').close();
      showToast('账号已删除');
      await refreshOverview();
    } catch (err) { showToast('删除失败: ' + err.message); }
  };

  $('btnCreateKey').onclick = async () => {
    try {
      const data = await api('/api/console/keys', { method: 'POST', body: JSON.stringify({ name: $('newKeyName').value.trim() || '默认密钥' }) });
      $('newKeyName').value = '';
      $('keyTicketMeta').textContent = `备注: ${data.key.name}`;
      $('keyTicketValue').textContent = data.plaintext;
      $('keyTicketDialog').showModal();
      await refreshOverview();
    } catch (err) { showToast('签发失败: ' + err.message); }
  };
  $('btnCopyKey').onclick = () => copyText($('keyTicketValue').textContent, '已复制 API Key');
  $('btnCopyKeySnippet').onclick = () => {
    const base = window.location.origin;
    copyText(`export ANTHROPIC_BASE_URL="${base}"\nexport ANTHROPIC_AUTH_TOKEN="${$('keyTicketValue').textContent}"\nexport ANTHROPIC_MODEL="gemini-neon"`, '已复制 Claude Code 配置');
  };
  $('btnCloseKeyTicket').onclick = () => $('keyTicketDialog').close();
  $('btnKeyDialogX').onclick = () => $('keyTicketDialog').close();

  $('btnSaveSettings').onclick = async () => {
    try {
      await api('/api/console/settings', {
        method: 'PATCH',
        body: JSON.stringify({
          prefix_cache_enabled: $('setPrefixCache').checked,
          max_concurrent: Number($('setMaxConc').value),
          queue_wait_ms: Number($('setQueueWait').value),
          queue_max_pending: Number($('setQueuePending').value),
          downgrade_backoff_retries: Number($('setBackoff').value),
          max_request_images: Number($('setMaxImages').value),
          log_level: $('setLogLevel').value,
          outbound_proxy: $('setProxy').value,
        }),
      });
      const toast = $('settingsToast');
      toast.textContent = '✓ 设置已保存并立即生效';
      toast.hidden = false;
      setTimeout(() => { toast.hidden = true; }, 3000);
      await refreshOverview();
    } catch (err) { showToast('保存失败: ' + err.message); }
  };

  $('btnTestProxy').onclick = async () => {
    const resEl = $('proxyTestResult');
    resEl.textContent = '测速中...';
    try {
      const res = await api('/api/console/proxy/test', { method: 'POST', body: JSON.stringify({ proxy_url: $('setProxy').value.trim() }) });
      resEl.textContent = res.ok ? `✓ 连通正常 (${res.http_status} · ${res.latency_ms}ms)` : `✗ 失败 (${res.latency_ms}ms): ${res.error}`;
    } catch (err) { resEl.textContent = '✗ 异常: ' + err.message; }
  };

  $('changePwForm').onsubmit = async (e) => {
    e.preventDefault();
    const cur = $('curPwInput').value;
    const np = $('newPwInput').value;
    const cf = $('confirmPwInput').value;
    if (np !== cf) { showToast('两次新密码不一致'); return; }
    try {
      await api('/api/console/auth/password', { method: 'POST', body: JSON.stringify({ current_password: cur, new_password: np }) });
      $('curPwInput').value = '';
      $('newPwInput').value = '';
      $('confirmPwInput').value = '';
      showToast('管理员密码已更新');
    } catch (err) { showToast('修改失败: ' + err.message); }
  };

  async function startOAuthFlow(targetAccountId = '') {
    activeFlowId = null;
    $('oauthTicketTitle').textContent = targetAccountId ? '重新授权 Google 账号' : 'Google 账号授权';
    $('oauthTicketStatus').textContent = '正在生成授权链接...';
    $('oauthAuthUrlDisplay').textContent = '生成中...';
    $('oauthOpenLink').href = '#';
    $('oauthCallbackInput').value = '';
    $('oauthCallbackErr').hidden = true;
    $('oauthTicketDialog').showModal();

    try {
      const data = await api('/api/console/accounts/oauth/begin', {
        method: 'POST',
        body: JSON.stringify({ target_account_id: targetAccountId, accept_terms: $('oauthAcceptTermsCheck').checked }),
      });
      activeFlowId = data.flow_id;
      $('oauthAuthUrlDisplay').textContent = data.authorization_url;
      $('oauthOpenLink').href = data.authorization_url;
      $('oauthTicketStatus').textContent = '步骤 1：点击「打开授权页 ↗」在浏览器登录，跳转本地地址无法访问属正常现象，复制地址栏后返回此处一键粘贴提交即可。';
    } catch (err) {
      $('oauthTicketStatus').textContent = '启动失败: ' + err.message;
      $('oauthAuthUrlDisplay').textContent = '生成失败，请关闭重试';
    }
  }

  $('btnStartOAuthMain').onclick = () => startOAuthFlow('');
  $('btnNewOAuthPanel').onclick = () => startOAuthFlow('');
  $('btnReconnect').onclick = () => { if (selectedAccountId) { $('accountSheetDialog').close(); startOAuthFlow(selectedAccountId); } };
  $('btnCopyOAuthUrl').onclick = () => copyText($('oauthAuthUrlDisplay').textContent, '已复制授权链接');
  $('oauthOpenLink').addEventListener('click', (ev) => {
    const href = $('oauthOpenLink').href;
    if (href && href !== '#' && window.RobinAndroid && typeof window.RobinAndroid.openExternalUrl === 'function') {
      ev.preventDefault();
      window.RobinAndroid.openExternalUrl(href);
    }
  });

  async function submitManualCallback() {
    if (!activeFlowId) {
      $('oauthCallbackErr').textContent = '授权会话未就绪，请关闭重试';
      $('oauthCallbackErr').hidden = false;
      return;
    }
    $('oauthCallbackErr').hidden = true;
    const raw = $('oauthCallbackInput').value.trim();
    if (!raw) {
      $('oauthCallbackErr').textContent = '请先粘贴完整回调 URL';
      $('oauthCallbackErr').hidden = false;
      return;
    }
    const submitBtn = $('btnSubmitCallback');
    submitBtn.disabled = true;
    submitBtn.textContent = '正在换取凭据...';
    try {
      const res = await api('/api/console/accounts/oauth/' + encodeURIComponent(activeFlowId) + '/callback', {
        method: 'POST',
        body: JSON.stringify({ callback_url: raw, accept_terms: $('oauthAcceptTermsCheck').checked }),
      });
      if (res.status === 'completed') {
        activeFlowId = null;
        $('oauthCallbackInput').value = '';
        $('oauthTicketDialog').close();
        showToast('授权成功: ' + (res.account?.email || ''));
        await refreshOverview();
      } else {
        $('oauthCallbackErr').textContent = '授权未完成，请重试';
        $('oauthCallbackErr').hidden = false;
      }
    } catch (err) {
      const msg = String(err.message || '');
      $('oauthCallbackErr').textContent = (err.code && !msg.startsWith(err.code)) ? `${err.code}: ${msg}` : (msg || '授权失败');
      $('oauthCallbackErr').hidden = false;
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = '提交回调完成授权';
    }
  }

  $('btnPasteAndSubmitOAuth').onclick = () => {
    if (window.RobinAndroid && typeof window.RobinAndroid.readClipboard === 'function') {
      const clip = String(window.RobinAndroid.readClipboard() || '').trim();
      if (!clip) {
        showToast('剪贴板为空，请先复制回调 URL');
        return;
      }
      $('oauthCallbackInput').value = clip;
      submitManualCallback();
    }
  };
  $('btnSubmitCallback').onclick = submitManualCallback;
  $('oauthCallbackInput').onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); submitManualCallback(); } };

  async function cancelOAuthDialog() {
    if (activeFlowId) {
      const fid = activeFlowId;
      activeFlowId = null;
      try { await api('/api/console/accounts/oauth/' + encodeURIComponent(fid), { method: 'DELETE' }); } catch {}
    }
    $('oauthTicketDialog').close();
  }
  $('btnCancelOAuth').onclick = cancelOAuthDialog;
  $('btnOAuthDialogX').onclick = cancelOAuthDialog;

  if ($('btnEditListenAddr')) $('btnEditListenAddr').onclick = () => {
    if (window.RobinAndroid && typeof window.RobinAndroid.openNativeConfig === 'function') window.RobinAndroid.openNativeConfig();
  };
  document.querySelectorAll('[data-host-preset]').forEach((b) => {
    b.onclick = () => { $('androidHostInput').value = b.dataset.hostPreset; };
  });
  if ($('btnSaveAndroidAddr')) $('btnSaveAndroidAddr').onclick = () => {
    if (!window.RobinAndroid || typeof window.RobinAndroid.saveListenAddress !== 'function') return;
    const host = $('androidHostInput').value.trim();
    const port = Number($('androidPortInput').value);
    try {
      const res = JSON.parse(window.RobinAndroid.saveListenAddress(host, port) || '{}');
      if (res.ok) {
        showToast('正在切换监听地址至 ' + res.address + '...');
      } else {
        showToast('保存失败: ' + (res.error || '格式无效'));
      }
    } catch {
      showToast('保存地址失败');
    }
  };
  if ($('btnAndroidConfig')) $('btnAndroidConfig').onclick = () => {
    if (window.RobinAndroid && typeof window.RobinAndroid.openNativeConfig === 'function') window.RobinAndroid.openNativeConfig();
  };
  if ($('btnAndroidBattery')) $('btnAndroidBattery').onclick = () => {
    if (window.RobinAndroid && typeof window.RobinAndroid.openBatterySettings === 'function') window.RobinAndroid.openBatterySettings();
  };
  if ($('btnAndroidRestart')) $('btnAndroidRestart').onclick = () => {
    if (window.RobinAndroid && typeof window.RobinAndroid.restartGateway === 'function') window.RobinAndroid.restartGateway();
  };

  window.RobinApp = {
    switchTab: (tab) => switchTab(tab, true),
    refresh: () => refreshOverview(),
    cycleTheme: () => cycleTheme(),
    openOAuth: () => startOAuthFlow(''),
  };

  initTheme();
  loadChats();
  checkAuth();
})();
