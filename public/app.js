(() => {
  const $ = (id) => document.getElementById(id);
  const uiIco = (name, cls = 'xs') => `<svg class="ui-ico ${cls}"><use href="#ico-${name}"/></svg>`;

  // State
  const state = {
    engineStatus: 'idle', // 'idle' | 'loading' | 'ready' | 'error'
    engineError: '',
    loadedModel: null,
    models: [],
    modelDirs: [],
    gpu: null,
    selectedModel: localStorage.getItem('eye_studio_model') || '',
    presets: [],
    chats: [],
    activeChatId: null,
    generating: false,
    loadingModel: false,
    abortController: null,
    pendingImages: [],
    params: {
      system_prompt: '',
      context_length: 16384,
      temperature: 0.7,
      top_p: 0.95,
      top_k: 40,
      repeat_penalty: 1.05,
      max_tokens: 0,
      gpu_offload: 'auto',
      kv_cache: 'q8_0',
      flash_attn: true,
      threads: 6,
      batch_size: 2048,
      ubatch_size: 512,
      auto_optimize: true
    }
  };

  // Load saved params
  try {
    const saved = JSON.parse(localStorage.getItem('eye_studio_params') || '{}');
    Object.assign(state.params, saved);
  } catch {}

  function saveParams() {
    localStorage.setItem('eye_studio_params', JSON.stringify(state.params));
  }

  function showToast(msg, ms = 2600) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => el.classList.add('hidden'), ms);
  }

  function formatNum(n) {
    return Math.round(n || 0).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  }

  // Approximate token estimator for Russian/English/code text (~3.2 chars/token)
  function estimateTokens(text) {
    if (!text) return 0;
    const str = typeof text === 'string' ? text : JSON.stringify(text);
    return Math.max(1, Math.ceil(str.length / 3.2));
  }

  function getActiveChat() {
    return state.chats.find((c) => c.id === state.activeChatId) || null;
  }

  function getLoadedContextLength() {
    const m = state.models.find((x) => x.id === state.selectedModel);
    if (m && m.loaded_context_length > 0) return m.loaded_context_length;
    if (m && m.max_context_length > 0 && state.params.context_length > m.max_context_length) {
      return m.max_context_length;
    }
    return state.params.context_length || 32768;
  }

  function computeChatContextTokens(chat) {
    if (!chat) return estimateTokens(state.params.system_prompt);
    // Prefer exact last usage from LM Studio if available, plus any trailing draft/new messages
    let lastUsageIdx = -1;
    let baseTokens = 0;
    for (let i = chat.messages.length - 1; i >= 0; i--) {
      const m = chat.messages[i];
      if (m.stats && m.stats.total_tokens > 0) {
        lastUsageIdx = i;
        baseTokens = m.stats.total_tokens;
        break;
      }
    }
    if (lastUsageIdx === -1) {
      baseTokens = estimateTokens(state.params.system_prompt);
      for (const m of chat.messages) {
        baseTokens += estimateTokens(m.content) + estimateTokens(m.thinking || '') + 6;
      }
    } else {
      for (let i = lastUsageIdx + 1; i < chat.messages.length; i++) {
        const m = chat.messages[i];
        baseTokens += estimateTokens(m.content) + estimateTokens(m.thinking || '') + 6;
      }
    }
    return baseTokens;
  }

  function updateContextMeter(overrideUsed = null) {
    const chat = getActiveChat();
    const draft = $('prompt-input').value || '';
    const used = (overrideUsed !== null ? overrideUsed : computeChatContextTokens(chat)) + (draft ? estimateTokens(draft) : 0);
    const limit = getLoadedContextLength();
    const pct = Math.min(100, limit > 0 ? (used / limit) * 100 : 0);

    $('stat-ctx-text').textContent = `${formatNum(used)} / ${formatNum(limit)} (${pct.toFixed(1)}%)`;
    const bar = $('stat-ctx-bar');
    bar.style.width = `${pct.toFixed(1)}%`;
    bar.classList.remove('warn', 'danger');
    if (pct >= 85) bar.classList.add('danger');
    else if (pct >= 65) bar.classList.add('warn');
  }

  // === Safe Markdown + Inline Image Renderer ===
  function escapeHtml(s) {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function isLikelyImageUrl(rawUrl) {
    if (!rawUrl) return false;
    const u = rawUrl.trim();
    if (/^\/api\/(local-image|img-proxy)\?/i.test(u)) return true;
    if (/^data:image\//i.test(u)) return true;
    if (/^(?:[A-Za-z]:\\|file:\/\/\/).+\.(?:png|jpe?g|webp|gif|bmp|svg)$/i.test(u)) return true;
    if (/^https?:\/\/[^\s"'<>]+\.(?:png|jpe?g|webp|gif|bmp|svg)(?:[?#][^\s"'<>]*)?$/i.test(u)) return true;
    if (/^https?:\/\/(?:images\.unsplash\.com|i\.imgur\.com|pbs\.twimg\.com|i\.redd\.it|media\.tenor\.com|encrypted-tbn\d*\.gstatic\.com|upload\.wikimedia\.org\/wikipedia\/commons\/thumb)\//i.test(u)) return true;
    return false;
  }

  function resolveImageSrc(rawUrl) {
    let u = String(rawUrl || '').trim().replace(/^<|>$/g, '');
    if (/^\/api\/(local-image|img-proxy)\?/i.test(u) || /^data:image\//i.test(u)) {
      return { src: u, fallback: u, orig: u };
    }
    if (/^file:\/\/\//i.test(u)) {
      const localPath = decodeURIComponent(u.replace(/^file:\/\/\//i, '')).replace(/\//g, '\\');
      const apiUrl = `/api/local-image?path=${encodeURIComponent(localPath)}`;
      return { src: apiUrl, fallback: apiUrl, orig: apiUrl };
    }
    if (/^[A-Za-z]:\\/.test(u)) {
      const apiUrl = `/api/local-image?path=${encodeURIComponent(u)}`;
      return { src: apiUrl, fallback: apiUrl, orig: apiUrl };
    }
    if (/^https?:\/\//i.test(u)) {
      return { src: `/api/img-proxy?url=${encodeURIComponent(u)}`, fallback: u, orig: u };
    }
    return { src: u, fallback: u, orig: u };
  }

  function makeInlineImgHtml(rawUrl, alt = '') {
    const { src, fallback, orig } = resolveImageSrc(rawUrl);
    const safeSrc = escapeHtml(src);
    const safeFb = escapeHtml(fallback);
    const safeOrig = escapeHtml(orig);
    const safeAlt = escapeHtml(alt || '');
    const cap = safeAlt ? `<div class="inline-img-cap" title="${safeAlt}">${safeAlt}</div>` : '';
    return `<span class="inline-img-wrap"><img class="inline-chat-img" src="${safeSrc}" data-fallback="${safeFb}" data-orig="${safeOrig}" alt="${safeAlt}" loading="lazy" onerror="if(!this.dataset.tried){this.dataset.tried='1';this.src=this.dataset.fallback;}else{this.closest('.inline-img-wrap').style.display='none';}" />${cap}</span>`;
  }

  function extractToolResultImages(toolCalls, existingText = '') {
    if (!Array.isArray(toolCalls) || toolCalls.length === 0) return '';
    const found = [];
    const seen = new Set();
    const lowerText = String(existingText || '').toLowerCase();

    function addImg(url, label = '') {
      const clean = String(url || '').trim().replace(/[),.;\]'"]+$/, '');
      if (!clean || !isLikelyImageUrl(clean)) return;
      const key = clean.toLowerCase();
      if (seen.has(key)) return;
      // Skip if the assistant already embedded this exact URL/filename in its own text
      const filePart = clean.split(/[\\/]/).pop()?.split('?')[0]?.toLowerCase() || '';
      if (lowerText.includes(key) || (filePart.length > 8 && lowerText.includes(filePart))) return;
      seen.add(key);
      found.push({ url: clean, label });
    }

    for (const tc of toolCalls) {
      if (!tc || tc.status === 'running' || !tc.resultText) continue;
      const txt = String(tc.resultText);
      // 1. JSON fields like local_path, image_path, render_path, export_path, image, thumbnail, url
      try {
        const obj = JSON.parse(txt);
        const scanObj = (v, hint = '') => {
          if (!v) return;
          if (typeof v === 'string') {
            if (isLikelyImageUrl(v)) addImg(v, hint || tc.name);
          } else if (Array.isArray(v)) {
            v.forEach((item) => scanObj(item, hint));
          } else if (typeof v === 'object') {
            const titleHint = v.title || v.prompt || hint;
            for (const [k, val] of Object.entries(v)) {
              if (typeof val === 'string' && /img|image|thumb|render|path|url|src|file/i.test(k)) {
                addImg(val, titleHint);
              } else if (val && typeof val === 'object') {
                scanObj(val, titleHint);
              }
            }
          }
        };
        scanObj(obj, tc.name);
      } catch {
        // 2. Plain text scan (e.g. web-search::image_search output!)
        const urlRe = /https?:\/\/[^\s"'<>)]+/gi;
        let m;
        while ((m = urlRe.exec(txt)) && found.length < 8) {
          if (isLikelyImageUrl(m[0])) addImg(m[0], tc.name);
        }
        const winPathRe = /[A-Za-z]:\\[^\r\n"'<>|]+?\.(?:png|jpe?g|webp|gif)/gi;
        while ((m = winPathRe.exec(txt)) && found.length < 8) {
          addImg(m[0], tc.name);
        }
      }
    }

    if (found.length === 0) return '';
    return `<div class="tool-img-gallery">${found.slice(0, 8).map((x) => makeInlineImgHtml(x.url, x.label)).join('')}</div>`;
  }

  function isActiveModelVision() {
    if (state.engineStatus === 'ready' && state.loadedModel) {
      if (typeof state.loadedModel.vision === 'boolean') return state.loadedModel.vision;
    }
    const sel = getSelectedModelObj();
    return !!(sel && (sel.vision || (sel.capabilities && sel.capabilities.vision)));
  }

  function extractGeneratedImageSources(toolName, resultText) {
    if (!resultText) return [];
    const txt = String(resultText);
    const paths = [];
    const seen = new Set();
    const isLocalImgPath = (s) =>
      /^[A-Za-z]:[\\/].+\.(?:png|jpe?g|webp|gif|bmp)$/i.test(s) || /^\/.+\.(?:png|jpe?g|webp|gif|bmp)$/i.test(s);
    const pushPath = (raw) => {
      const clean = String(raw || '').trim().replace(/[),.;\]'"]+$/, '');
      if (!clean || seen.has(clean.toLowerCase())) return;
      if (isLocalImgPath(clean) || ((toolName === 'generate_image' || toolName === 'edit_image') && isLikelyImageUrl(clean))) {
        seen.add(clean.toLowerCase());
        paths.push(clean);
      }
    };
    try {
      const obj = JSON.parse(txt);
      const scan = (v) => {
        if (!v) return;
        if (typeof v === 'string') {
          pushPath(v);
        } else if (Array.isArray(v)) {
          v.forEach(scan);
        } else if (typeof v === 'object') {
          for (const [k, val] of Object.entries(v)) {
            if (typeof val === 'string' && /local_path|image_path|render_path|output_path|file_path|path|image|img/i.test(k)) {
              pushPath(val);
            } else if (val && typeof val === 'object') {
              scan(val);
            }
          }
        }
      };
      scan(obj);
    } catch {
      const winPathRe = /[A-Za-z]:\\[^\r\n"'<>|]+?\.(?:png|jpe?g|webp|gif)/gi;
      let m;
      while ((m = winPathRe.exec(txt)) && paths.length < 2) {
        pushPath(m[0]);
      }
    }
    return paths.slice(0, 2);
  }

  async function imageSrcToVisionDataUrl(rawUrl, maxSide = 768) {
    try {
      const { src } = resolveImageSrc(rawUrl);
      if (!src) return null;
      if (src.startsWith('data:image/')) return src;
      const resp = await fetch(src);
      if (!resp.ok) return null;
      const blob = await resp.blob();
      return await blobToOptimizedDataUrl(blob, maxSide, 0.86);
    } catch {
      return null;
    }
  }

  function blobToOptimizedDataUrl(blob, maxSide = 1536, quality = 0.88) {
    return new Promise((resolve) => {
      const objUrl = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => {
        try {
          let w = img.naturalWidth || img.width;
          let h = img.naturalHeight || img.height;
          if (!w || !h) {
            URL.revokeObjectURL(objUrl);
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result);
            reader.onerror = () => resolve(null);
            reader.readAsDataURL(blob);
            return;
          }
          const scale = Math.min(1, maxSide / Math.max(w, h));
          const tw = Math.max(1, Math.round(w * scale));
          const th = Math.max(1, Math.round(h * scale));
          const canvas = document.createElement('canvas');
          canvas.width = tw;
          canvas.height = th;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(img, 0, 0, tw, th);
          URL.revokeObjectURL(objUrl);
          // Use JPEG for large photos/renders to keep context & chats.json compact; PNG for tiny transparent icons
          const mime = blob.type === 'image/png' && blob.size < 180 * 1024 && scale === 1 ? 'image/png' : 'image/jpeg';
          resolve(canvas.toDataURL(mime, quality));
        } catch {
          URL.revokeObjectURL(objUrl);
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result);
          reader.onerror = () => resolve(null);
          reader.readAsDataURL(blob);
        }
      };
      img.onerror = () => {
        URL.revokeObjectURL(objUrl);
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => resolve(null);
        reader.readAsDataURL(blob);
      };
      img.src = objUrl;
    });
  }

  async function attachImageFiles(files, sourceLabel = '') {
    const imgFiles = Array.from(files || []).filter((f) => f && f.type && f.type.startsWith('image/'));
    if (imgFiles.length === 0) return false;
    let added = 0;
    for (const file of imgFiles) {
      const dataUrl = await blobToOptimizedDataUrl(file, 1536, 0.88);
      if (dataUrl) {
        state.pendingImages.push(dataUrl);
        added++;
      }
    }
    if (added > 0) {
      renderAttachments();
      const suffix = sourceLabel ? ` (${sourceLabel})` : '';
      if (!isActiveModelVision()) {
        showToast(`Прикреплено фото: ${added}${suffix}. Для просмотра выбери модель с 👁 Vision`, 3400);
      } else {
        showToast(added === 1 ? `Фото добавлено${suffix}` : `Добавлено фото: ${added}${suffix}`, 1800);
      }
    }
    return added > 0;
  }

  function renderMarkdown(rawText) {
    if (!rawText) return '';
    const codeBlocks = [];
    const mediaTokens = [];
    const pushMedia = (html) => {
      const idx = mediaTokens.length;
      mediaTokens.push(html);
      return `@@MEDIA_${idx}@@`;
    };

    let text = rawText.replace(/```([a-zA-Z0-9_+-]*)\n?([\s\S]*?)```/g, (_, lang, code) => {
      const idx = codeBlocks.length;
      const rawCode = code.replace(/\n$/, '');
      const l = (lang || '').toLowerCase().trim();
      const isHtml = l === 'html' || l === 'htm' || l === 'svg' || (!l && /^\s*(?:<!doctype\s+html|<html|<svg)/i.test(rawCode));
      const isPy = l === 'python' || l === 'py';
      const isJs = l === 'js' || l === 'javascript';
      const isBat = l === 'bat' || l === 'batch' || l === 'cmd';
      const safeLang = escapeHtml(lang || (isHtml ? 'html' : 'code'));
      const safeCode = escapeHtml(rawCode);
      const extraBtns = [];
      const pipInBlock = extractPipCommands(rawCode);
      if (pipInBlock.length > 0 && !isPy && !isHtml && !isJs && !isBat) {
        const pkgsJoined = Array.from(new Set(pipInBlock.flatMap((x) => x.packages))).join(' ');
        if (pkgsJoined) {
          extraBtns.push(`<button class="art-btn pip code-inline-btn" data-pip-pkgs="${escapeHtml(pkgsJoined)}" title="Установить пакеты через pip прямо из чата">${uiIco('box')}<span>Установить</span></button>`);
        }
      }
      if (isHtml) {
        extraBtns.push(`<button class="art-btn run code-inline-btn" data-cb-act="html-preview">${uiIco('play')}<span>Запустить в чате</span></button>`);
        extraBtns.push(`<button class="art-btn code-inline-btn" data-cb-act="html-window" title="Открыть страницу в новом окне">↗ В окне</button>`);
      } else if (isPy) {
        extraBtns.push(`<button class="art-btn run code-inline-btn" data-cb-act="py-run">${uiIco('play')}<span>Запустить .py</span></button>`);
        extraBtns.push(`<button class="art-btn code-inline-btn" data-cb-act="py-cmd" title="Запустить в окне CMD">${uiIco('terminal')}<span>CMD</span></button>`);
      } else if (isBat) {
        extraBtns.push(`<button class="art-btn run code-inline-btn" data-cb-act="bat-run">${uiIco('play')}<span>Запустить .bat</span></button>`);
        extraBtns.push(`<button class="art-btn code-inline-btn" data-cb-act="bat-cmd" title="Запустить .bat в окне CMD">${uiIco('terminal')}<span>CMD</span></button>`);
      } else if (isJs) {
        extraBtns.push(`<button class="art-btn run code-inline-btn" data-cb-act="js-run">${uiIco('play')}<span>Запустить .js</span></button>`);
      }
      codeBlocks.push(
        `<div class="code-block" data-cb-lang="${escapeHtml(isHtml ? 'html' : isPy ? 'py' : isJs ? 'js' : l)}"><div class="code-header"><span>${safeLang}</span><div class="artifact-actions">${extraBtns.join('')}<button class="code-copy-btn" data-copy-idx="${idx}">Копировать</button></div></div><pre><code>${safeCode}</code></pre><div class="artifact-preview-wrap hidden"></div><div class="artifact-console hidden"></div></div>`
      );
      return `@@CODEBLOCK_${idx}@@`;
    });

    // Handle unfinished streaming code fence cleanly
    text = text.replace(/```([a-zA-Z0-9_+-]*)\n?([\s\S]*)$/, (_, lang, code) => {
      const idx = codeBlocks.length;
      const safeLang = escapeHtml(lang || 'code');
      const safeCode = escapeHtml(code);
      codeBlocks.push(
        `<div class="code-block"><div class="code-header"><span>${safeLang}</span></div><pre><code>${safeCode}</code></pre></div>`
      );
      return `@@CODEBLOCK_${idx}@@`;
    });

    // 1. Markdown images: ![alt](url)
    text = text.replace(/!\[([^\]]*)\]\(([^)\s]+(?:\s+[^)]*)?)\)/g, (_, alt, rawUrl) => {
      const url = rawUrl.trim().replace(/^<|>$/g, '');
      return pushMedia(makeInlineImgHtml(url, alt));
    });

    // 2. Markdown links: [label](url) -> if URL is an image, render inline image directly!
    text = text.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, rawUrl) => {
      const url = rawUrl.trim();
      if (isLikelyImageUrl(url)) {
        return pushMedia(makeInlineImgHtml(url, label));
      }
      if (/^https?:\/\//i.test(url)) {
        return pushMedia(`<a href="${escapeHtml(url)}" target="_blank" rel="noopener">${escapeHtml(label)}</a>`);
      }
      return `${label} (${url})`;
    });

    // 3. Bare image URLs in text (http/https ending in image ext or known image hosts)
    text = text.replace(/(^|[\s(])(https?:\/\/[^\s"'<>)\]]+)/gi, (full, pre, url) => {
      const clean = url.replace(/[.,;!?]+$/, '');
      const trail = url.slice(clean.length);
      if (isLikelyImageUrl(clean)) {
        return pre + pushMedia(makeInlineImgHtml(clean, '')) + trail;
      }
      return pre + pushMedia(`<a href="${escapeHtml(clean)}" target="_blank" rel="noopener">${escapeHtml(clean)}</a>`) + trail;
    });

    // 4. Bare Windows local image paths (e.g. C:\...\img.png or D:\...\render.jpg)
    text = text.replace(/(^|[\s(`"])([A-Za-z]:\\[^\r\n"'<>|`]+?\.(?:png|jpe?g|webp|gif))/gi, (full, pre, localPath) => {
      return pre + pushMedia(makeInlineImgHtml(localPath, localPath.split('\\').pop()));
    });

    text = escapeHtml(text);

    // Inline code
    text = text.replace(/`([^`\n]+)`/g, '<code>$1</code>');
    // Bold & italic
    text = text.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    text = text.replace(/\*([^*\n]+)\*/g, '<em>$1</em>');

    // Line-by-line blocks
    const lines = text.split('\n');
    const out = [];
    let inUl = false;
    let inOl = false;

    const closeLists = () => {
      if (inUl) { out.push('</ul>'); inUl = false; }
      if (inOl) { out.push('</ol>'); inOl = false; }
    };

    for (const line of lines) {
      if (/^@@CODEBLOCK_\d+@@$/.test(line.trim())) {
        closeLists();
        out.push(line.trim());
        continue;
      }
      const h3 = line.match(/^###\s+(.+)/);
      const h2 = line.match(/^##\s+(.+)/);
      const h1 = line.match(/^#\s+(.+)/);
      const bq = line.match(/^&gt;\s?(.*)/);
      const ul = line.match(/^[-*]\s+(.+)/);
      const ol = line.match(/^\d+\.\s+(.+)/);

      if (h3) { closeLists(); out.push(`<h3>${h3[1]}</h3>`); }
      else if (h2) { closeLists(); out.push(`<h2>${h2[1]}</h2>`); }
      else if (h1) { closeLists(); out.push(`<h1>${h1[1]}</h1>`); }
      else if (bq) { closeLists(); out.push(`<blockquote>${bq[1]}</blockquote>`); }
      else if (ul) {
        if (inOl) { out.push('</ol>'); inOl = false; }
        if (!inUl) { out.push('<ul>'); inUl = true; }
        out.push(`<li>${ul[1]}</li>`);
      } else if (ol) {
        if (inUl) { out.push('</ul>'); inUl = false; }
        if (!inOl) { out.push('<ol>'); inOl = true; }
        out.push(`<li>${ol[1]}</li>`);
      } else if (line.trim() === '') {
        closeLists();
      } else {
        closeLists();
        out.push(`<p>${line}</p>`);
      }
    }
    closeLists();

    let html = out.join('');
    html = html.replace(/@@CODEBLOCK_(\d+)@@/g, (_, idx) => codeBlocks[Number(idx)] || '');
    html = html.replace(/@@MEDIA_(\d+)@@/g, (_, idx) => mediaTokens[Number(idx)] || '');
    return html;
  }

  // Split <think>...</think> for reasoning models (Qwen3.6, DeepSeek-R1, etc.)
  function splitThinking(raw, explicitReasoning = '') {
    let thinking = explicitReasoning || '';
    let content = raw || '';
    let isThinkingOpen = false;

    const matchComplete = content.match(/<think>([\s\S]*?)<\/think>/i);
    if (matchComplete) {
      thinking = (thinking ? thinking + '\n' : '') + matchComplete[1].trim();
      content = content.replace(/<think>[\s\S]*?<\/think>/i, '').trimStart();
    } else {
      const openIdx = content.search(/<think>/i);
      if (openIdx !== -1) {
        isThinkingOpen = true;
        thinking = (thinking ? thinking + '\n' : '') + content.slice(openIdx + 7).trimStart();
        content = content.slice(0, openIdx).trim();
      }
    }
    return { thinking, content, isThinkingOpen };
  }

  // === Persistence ===
  async function loadChats() {
    try {
      const r = await fetch('/api/chats');
      const data = await r.json();
      if (Array.isArray(data.chats)) {
        state.chats = data.chats;
      }
    } catch {}
    if (state.chats.length === 0) {
      createNewChat(false);
    } else {
      state.activeChatId = state.chats[0].id;
    }
    renderChatList();
    renderMessages();
  }

  let saveTimer = null;
  function persistChats() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      fetch('/api/chats', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chats: state.chats })
      }).catch(() => {});
    }, 250);
  }

  function createNewChat(shouldSave = true) {
    const id = 'chat_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
    const chat = {
      id,
      title: 'Новый чат',
      createdAt: Date.now(),
      model: state.selectedModel,
      messages: []
    };
    state.chats.unshift(chat);
    state.activeChatId = id;
    if (shouldSave) persistChats();
    renderChatList();
    renderMessages();
    $('stat-tps').textContent = '— tok/s';
    $('stat-ttft').textContent = '—';
    updateContextMeter();
  }

  function renderChatList() {
    const query = ($('chat-search').value || '').trim().toLowerCase();
    const list = $('chat-list');
    list.innerHTML = '';

    for (const chat of state.chats) {
      if (query && !chat.title.toLowerCase().includes(query)) continue;
      const item = document.createElement('div');
      item.className = 'chat-item' + (chat.id === state.activeChatId ? ' active' : '');
      const msgCount = chat.messages.length;
      const ctxTok = computeChatContextTokens(chat);
      item.innerHTML = `
        <div class="chat-item-main">
          <div class="chat-item-title">${escapeHtml(chat.title)}</div>
          <div class="chat-item-meta">${msgCount} сообщ. · ~${formatNum(ctxTok)} tok</div>
        </div>
        <button class="chat-del-btn" title="Удалить чат">✕</button>
      `;
      item.addEventListener('click', (e) => {
        if (e.target.closest('.chat-del-btn')) return;
        if (state.generating) return;
        state.activeChatId = chat.id;
        renderChatList();
        renderMessages();
        updateContextMeter();
      });
      item.querySelector('.chat-del-btn').addEventListener('click', (e) => {
        e.stopPropagation();
        if (state.generating) return;
        state.chats = state.chats.filter((c) => c.id !== chat.id);
        if (state.chats.length === 0) createNewChat(false);
        else if (state.activeChatId === chat.id) state.activeChatId = state.chats[0].id;
        persistChats();
        renderChatList();
        renderMessages();
        updateContextMeter();
      });
      list.appendChild(item);
    }
  }

  function renderMessages() {
    const container = $('messages');
    const chat = getActiveChat();
    if (!chat || chat.messages.length === 0) {
      container.innerHTML = '';
      container.appendChild(buildEmptyState());
      updateContextMeter();
      return;
    }

    container.innerHTML = '';
    chat.messages.forEach((msg, idx) => {
      container.appendChild(createMessageNode(msg, idx));
    });
    container.scrollTop = container.scrollHeight;
    updateContextMeter();
  }

  function buildEmptyState() {
    const wrap = document.createElement('div');
    wrap.id = 'empty-state';
    wrap.className = 'empty-state';
    const loaded = state.loadedModel;
    const subText = loaded
      ? `В памяти GPU: ${loaded.id} · контекст ${formatNum(loaded.context_length || state.params.context_length)} токенов · KV ${loaded.kv_cache || 'q8_0'}.`
      : state.models.length > 0
        ? `Найдено ${state.models.length} локальных GGUF-моделей. Выбери модель сверху и нажми «Загрузить» (или просто напиши — загрузится сама!).`
        : 'Добавь папку с GGUF-моделями в панели «Параметры» справа.';
    wrap.innerHTML = `
      <div class="empty-spacer"></div>
      <div class="empty-card glass">
        <div class="empty-title">Eye Studio — автономный движок (llama.cpp CUDA)</div>
        <div class="empty-sub">${escapeHtml(subText)}</div>
        <div class="quick-actions">
          <button class="chip-btn" data-prompt="Привет! Кратко расскажи о себе и проверь, как быстро ты отвечаешь.">Проверить скорость</button>
          <button class="chip-btn" data-prompt="Напиши чистый Python-скрипт для мониторинга загрузки CPU и GPU.">Тест кода</button>
          <button class="chip-btn" data-prompt="Объясни простыми словами, как работает контекстное окно в LLM.">Про контекст</button>
        </div>
      </div>
    `;
    wrap.querySelectorAll('.chip-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        $('prompt-input').value = btn.dataset.prompt;
        sendMessage();
      });
    });
    return wrap;
  }

  function formatMetricsHtml(stats) {
    if (!stats) return '';
    const parts = [];
    if (stats.tps > 0) parts.push(`<span class="metric-highlight">${uiIco('bolt')} ${stats.tps.toFixed(1)} tok/s</span>`);
    if (stats.ttft_ms > 0) {
      const ttftStr = stats.ttft_ms >= 1000 ? `${(stats.ttft_ms / 1000).toFixed(2)}s` : `${Math.round(stats.ttft_ms)}ms`;
      parts.push(`<span>TTFT ${ttftStr}</span>`);
    }
    if (stats.prompt_tokens > 0) parts.push(`<span>вход ${formatNum(stats.prompt_tokens)}</span>`);
    if (stats.completion_tokens > 0) parts.push(`<span>выход ${formatNum(stats.completion_tokens)}</span>`);
    if (stats.total_tokens > 0) parts.push(`<span>итого ${formatNum(stats.total_tokens)} tok</span>`);
    if (stats.duration_s > 0) parts.push(`<span>${stats.duration_s.toFixed(1)}с</span>`);
    return parts.join('');
  }

  function createMessageNode(msg, idx) {
    const el = document.createElement('div');
    el.className = `msg ${msg.role}`;
    el.dataset.idx = String(idx);

    const roleName = msg.role === 'user' ? 'Ты' : (msg.model || state.selectedModel || 'Ассистент');
    let imagesHtml = '';
    if (Array.isArray(msg.images) && msg.images.length > 0) {
      imagesHtml = `<div class="msg-images">${msg.images.map((src) => `<img src="${src}" alt="attachment" />`).join('')}</div>`;
    }

    let thinkHtml = '';
    if (msg.thinking) {
      const label = msg.isThinkingOpen
        ? 'Думает...'
        : msg.thinkSeconds
          ? `Размышления (${msg.thinkSeconds.toFixed(1)}с)`
          : 'Размышления модели';
      thinkHtml = `
        <details class="think-box" ${msg.isThinkingOpen ? 'open' : ''}>
          <summary>${label}</summary>
          <div class="think-content">${escapeHtml(msg.thinking)}</div>
        </details>
      `;
    }

    const toolsHtml = renderToolCallsHtml(msg.toolCalls);
    const artifactCardsHtml = renderArtifactFilesHtml(msg.toolCalls, msg.streaming);
    const pipBarHtml = msg.role === 'assistant' ? renderPipInstallBarHtml(msg.content, msg.toolCalls) : '';
    const toolGalleryHtml = extractToolResultImages(msg.toolCalls, msg.content);
    const autoTagHtml =
      msg.role === 'assistant' && Array.isArray(msg.autoToolsUsed)
        ? `<div class="msg-auto-tools-tag" title="Авто-подбор инструментов для этого запроса">${uiIco('bolt')}<span>${
            msg.autoToolsUsed.length > 0 ? escapeHtml(msg.autoToolsUsed.join(', ')) : 'без инструментов'
          }</span></div>`
        : '';

    const bodyHtml = msg.role === 'user'
      ? `<div class="md">${escapeHtml(msg.content).replace(/\n/g, '<br>')}</div>`
      : `<div class="md">${renderMarkdown(msg.content || (msg.streaming ? '▍' : ''))}</div>`;

    el.innerHTML = `
      <div class="msg-role"><span>${escapeHtml(roleName)}</span></div>
      <div class="msg-bubble">${imagesHtml}${autoTagHtml}${thinkHtml}${toolsHtml}${artifactCardsHtml}${toolGalleryHtml}${bodyHtml}${pipBarHtml}</div>
      <div class="msg-footer">
        <div class="msg-metrics">${formatMetricsHtml(msg.stats)}</div>
        <div class="msg-actions">
          <button class="msg-act-btn btn-copy-msg">Копировать</button>
          ${msg.role === 'assistant' ? '<button class="msg-act-btn btn-regen-msg">Повторить</button>' : ''}
          <button class="msg-act-btn btn-del-msg">Удалить</button>
        </div>
      </div>
    `;

    // Wire copy buttons inside code blocks
    el.querySelectorAll('.code-copy-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const code = btn.closest('.code-block').querySelector('pre code').textContent;
        navigator.clipboard.writeText(code);
        btn.textContent = 'Скопировано!';
        setTimeout(() => (btn.textContent = 'Копировать'), 1400);
      });
    });

    el.querySelector('.btn-copy-msg').addEventListener('click', () => {
      navigator.clipboard.writeText(msg.content || '');
      showToast('Текст скопирован');
    });

    const regenBtn = el.querySelector('.btn-regen-msg');
    if (regenBtn) {
      regenBtn.addEventListener('click', () => {
        if (state.generating) return;
        const chat = getActiveChat();
        if (!chat) return;
        // Trim assistant message and regenerate
        chat.messages = chat.messages.slice(0, idx);
        persistChats();
        renderMessages();
        generateReply();
      });
    }

    el.querySelector('.btn-del-msg').addEventListener('click', () => {
      if (state.generating) return;
      const chat = getActiveChat();
      if (!chat) return;
      chat.messages.splice(idx, 1);
      persistChats();
      renderChatList();
      renderMessages();
    });

    return el;
  }

  // === Standalone Engine Status, GGUF Scanner, GPU VRAM & Presets ===
  async function refreshStatus() {
    try {
      const res = await fetch('/api/status');
      const data = await res.json();
      state.engineStatus = data.engineStatus || 'idle';
      state.engineError = data.engineError || '';
      state.loadedModel = data.loadedModel || null;
      state.models = Array.isArray(data.models) ? data.models : [];
      state.gpu = data.gpu || null;
      state.modelDirs = Array.isArray(data.modelDirs) ? data.modelDirs : [];
      state.tgDirs = Array.isArray(data.tgDirs) ? data.tgDirs : [];
      state.tgScripts = Array.isArray(data.tgScripts) ? data.tgScripts : [];
      state.apiServer = data.apiServer || { running: false, port: 1234, host: '127.0.0.1', cors: true, jitLoad: true, requestCount: 0 };
      state.generatedStats = data.generatedStats || { count: 0, sizeMB: 0, dir: '' };
      if (Array.isArray(data.activeDownloads)) {
        state.activeDownloads = data.activeDownloads;
        renderStoreDownloads();
      }

      const dot = $('server-dot');
      const txt = $('server-status-text');

      if (state.engineStatus === 'ready' && state.loadedModel) {
        dot.className = 'dot online';
        txt.textContent = 'CUDA · Готов';
      } else if (state.engineStatus === 'loading' || state.loadingModel) {
        dot.className = 'dot loading';
        txt.textContent = 'Загрузка...';
      } else if (state.engineStatus === 'error') {
        dot.className = 'dot offline';
        txt.textContent = 'Ошибка движка';
      } else {
        dot.className = 'dot';
        txt.textContent = 'Ожидание (0 VRAM)';
      }

      renderGpuMeter();
      renderModelSelect();
      renderLoadedInfo();
      renderGeneratedStorage();
      renderModelDirs();
      renderApiServerUI();
      renderTgDirs();
      renderTgScripts();
      updateContextMeter();

      const chat = getActiveChat();
      if (chat && chat.messages.length === 0) {
        renderMessages();
      }
    } catch {
      $('server-dot').className = 'dot offline';
      $('server-status-text').textContent = 'Нет связи';
    }
  }

  function renderGpuMeter() {
    const chip = $('gpu-chip');
    if (!state.gpu) {
      chip.classList.add('hidden');
      return;
    }
    chip.classList.remove('hidden');
    const usedGB = (state.gpu.vramUsedMB / 1024).toFixed(1);
    const totalGB = (state.gpu.vramTotalMB / 1024).toFixed(0);
    const pct = state.gpu.vramTotalMB > 0 ? Math.min(100, (state.gpu.vramUsedMB / state.gpu.vramTotalMB) * 100) : 0;
    $('stat-gpu-name').textContent = `${state.gpu.name} · ${state.gpu.tempC}°C`;
    $('stat-gpu-text').textContent = `${usedGB}/${totalGB} GB`;
    const bar = $('stat-gpu-bar');
    bar.style.width = `${pct.toFixed(1)}%`;
    bar.classList.remove('warn', 'danger');
    if (pct >= 90) bar.classList.add('danger');
    else if (pct >= 72) bar.classList.add('warn');
  }

  function renderModelDirs() {
    const list = $('model-dirs-list');
    if (!list) return;
    list.innerHTML = '';
    for (const dir of state.modelDirs) {
      const row = document.createElement('div');
      row.className = 'dir-row';
      row.innerHTML = `<span class="dir-path" title="${escapeHtml(dir)}">${escapeHtml(dir)}</span><button class="link-btn danger" title="Убрать папку">✕</button>`;
      row.querySelector('button').addEventListener('click', async () => {
        await fetch('/api/model-dirs', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ remove: dir })
        });
        refreshStatus();
      });
      list.appendChild(row);
    }
  }

  function renderModelSelect() {
    const sel = $('model-select');
    const prev = state.selectedModel;
    sel.innerHTML = '';

    if (state.models.length === 0) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = 'GGUF-модели не найдены';
      sel.appendChild(opt);
      return;
    }

    const sorted = [...state.models].sort((a, b) => {
      if (a.state === 'loaded' && b.state !== 'loaded') return -1;
      if (b.state === 'loaded' && a.state !== 'loaded') return 1;
      return a.sizeGB - b.sizeGB;
    });

    for (const m of sorted) {
      const opt = document.createElement('option');
      opt.value = m.id;
      const badge = m.state === 'loaded' ? '● ' : m.state === 'loading' ? '◐ ' : '○ ';
      const c = m.capabilities || {};
      opt.textContent = `${badge}${m.id} (${m.sizeGB} GB · ${m.quantization})`;
      sel.appendChild(opt);
    }

    if (prev && sorted.some((m) => m.id === prev)) {
      sel.value = prev;
    } else {
      sel.value = sorted[0].id;
      state.selectedModel = sorted[0].id;
      localStorage.setItem('eye_studio_model', state.selectedModel);
    }

    // Auto-apply optimal hardware profile on initial model discovery if enabled
    if (state.params.auto_optimize !== false && !state._appliedInitialOptimal) {
      const chosen = sorted.find((m) => m.id === sel.value);
      if (chosen && chosen.recommended) {
        applyOptimalProfileForModel(chosen, false);
        state._appliedInitialOptimal = true;
      }
    } else {
      updateOptimalBadge();
    }

    // Topbar clear Load / Unload controls
    const quickBtn = $('btn-quick-load');
    const unloadBtn = $('btn-quick-unload');
    const anyLoaded = state.engineStatus === 'ready' && !!state.loadedModel;
    const isLoadedSelected = anyLoaded && state.loadedModel.id === sel.value;

    if (quickBtn && !state.loadingModel) {
      quickBtn.textContent = isLoadedSelected ? '↻ Перезагрузить' : '▶ Загрузить';
      quickBtn.classList.toggle('hidden', isLoadedSelected);
    }
    if (unloadBtn) {
      unloadBtn.classList.toggle('hidden', !anyLoaded || state.loadingModel);
    }

    renderModelCaps();
  }

  function getSelectedModelObj() {
    return state.models.find((x) => x.id === state.selectedModel) || state.loadedModel || null;
  }

  function renderModelCaps() {
    const m = getSelectedModelObj();
    const caps = (m && m.capabilities) || {};
    const elTools = $('cap-tools');
    const elVision = $('cap-vision');
    const elThink = $('cap-thinking');
    if (elTools) {
      elTools.className = 'cap-pill' + (caps.tools ? ' on' : '');
      elTools.title = caps.tools ? 'Инструменты (Function Calling): поддерживаются' : 'Инструменты: не обнаружены в шаблоне GGUF';
    }
    if (elVision) {
      elVision.className = 'cap-pill' + (caps.vision ? ' on' : caps.visionNeedsMmproj ? ' warn' : '');
      elVision.title = caps.vision
        ? 'Зрение (Vision): активно (mmproj подключён)'
        : caps.visionNeedsMmproj
          ? 'Зрение: модель мультимодальна, но в папке нет файла mmproj'
          : 'Зрение (Vision): не поддерживается';
    }
    if (elThink) {
      elThink.className = 'cap-pill' + (caps.thinking ? ' on' : '');
      elThink.title = caps.thinking ? 'Мышление (Reasoning / <think>): поддерживается' : 'Мышление: обычная instruct-модель';
    }
    const hint = $('tools-compat-hint');
    if (hint && m) {
      hint.textContent = caps.tools
        ? `Модель ${m.id} поддерживает вызов инструментов — включённые инструменты передаются автоматически.`
        : `У модели ${m.id} не найден шаблон инструментов — вызов функций может не сработать.`;
    }
  }

  function renderLoadedInfo() {
    const el = $('loaded-model-info');
    if (state.engineStatus === 'loading') {
      el.textContent = 'Загрузка модели в GPU...';
      return;
    }
    if (!state.loadedModel || state.engineStatus !== 'ready') {
      el.textContent = state.engineError ? `Ошибка: ${state.engineError}` : 'Не загружена (VRAM свободна)';
      return;
    }
    const m = state.loadedModel;
    const layersStr = m.offloadedLayers > 0 ? `GPU ${m.offloadedLayers}/${m.totalLayers || '?'}` : '';
    const meta = [
      `${m.sizeGB} GB`,
      m.quantization,
      m.context_length ? `${formatNum(m.context_length)} ctx` : '',
      layersStr,
      m.kv_cache ? `KV:${m.kv_cache}` : ''
    ].filter(Boolean).join(' · ');
    const c = m.capabilities || {};
    const capBadges = [
      c.tools ? `<span class="mini-cap">${uiIco('wrench')}<span>Инструменты</span></span>` : '',
      c.vision ? `<span class="mini-cap">${uiIco('eye')}<span>Зрение</span></span>` : '',
      c.thinking ? `<span class="mini-cap">${uiIco('brain')}<span>Мышление</span></span>` : ''
    ].filter(Boolean).join('');
    el.innerHTML = `<div>● ${escapeHtml(m.id)}<br><span style="color:var(--text-muted)">${escapeHtml(meta)}</span>${capBadges ? `<div class="loaded-caps-row">${capBadges}</div>` : ''}</div>`;
  }

  // === Real-Time Loading Progress Banner ===
  let loadPollTimer = null;

  function showLoadBanner(modelName, stage = 'Инициализация CUDA...', pct = 8, elapsedSec = 0, logLine = '') {
    const b = $('load-banner');
    if (!b) return;
    b.classList.remove('hidden');
    $('load-banner-model').textContent = modelName || state.selectedModel || 'Загрузка модели...';
    $('load-banner-stage').textContent = stage;
    $('load-banner-pct').textContent = `${Math.round(pct)}%`;
    $('load-progress-fill').style.width = `${Math.max(4, Math.min(100, pct))}%`;
    $('load-banner-time').textContent = `${Number(elapsedSec || 0).toFixed(1)}с`;
    $('load-banner-log').textContent = logLine || '';
  }

  function hideLoadBanner() {
    clearInterval(loadPollTimer);
    loadPollTimer = null;
    const b = $('load-banner');
    if (b) b.classList.add('hidden');
  }

  function startLoadProgressPolling(modelName) {
    clearInterval(loadPollTimer);
    showLoadBanner(modelName, 'Запуск CUDA-движка...', 8, 0, '');
    loadPollTimer = setInterval(async () => {
      try {
        const r = await fetch('/api/engine/progress');
        const p = await r.json();
        if (p.status === 'loading') {
          showLoadBanner(p.model || modelName, p.stage || 'Загрузка весов...', p.progress || 15, p.elapsedSec || 0, p.lastLogLine || '');
        } else if (p.status === 'ready') {
          showLoadBanner(p.model || modelName, 'Готово!', 100, p.elapsedSec || 0, '');
          setTimeout(hideLoadBanner, 650);
        } else {
          hideLoadBanner();
        }
      } catch {}
    }, 250);
  }

  async function unloadCurrentModel() {
    const unloadBtn = $('btn-quick-unload');
    if (unloadBtn) { unloadBtn.disabled = true; unloadBtn.textContent = 'Выгрузка...'; }
    showToast('Выгрузка модели и очистка VRAM...');
    try {
      const r = await fetch('/api/models/unload', { method: 'POST' });
      const d = await r.json();
      if (d.ok) {
        if (d.gpu) { state.gpu = d.gpu; renderGpuMeter(); }
        $('load-status').textContent = 'Выгружена — VRAM свободна';
        showToast('Модель выгружена, VRAM свободна!');
        await refreshStatus();
      } else {
        showToast('Ошибка выгрузки: ' + (d.error || ''), 3500);
      }
    } finally {
      if (unloadBtn) { unloadBtn.disabled = false; unloadBtn.textContent = '■ Выгрузить'; }
    }
  }

  function updateOptimalBadge() {
    const badge = $('auto-opt-badge');
    const toggle = $('auto-opt-toggle');
    if (toggle) toggle.checked = state.params.auto_optimize !== false;
    if (!badge) return;
    const m = getSelectedModelObj();
    if (state.params.auto_optimize === false) {
      badge.textContent = 'Ручной режим — используются твои ползунки';
      return;
    }
    if (m && m.recommended && m.recommended.label) {
      badge.textContent = `Авто: ${m.recommended.label} · T=${m.recommended.temperature} · K=${m.recommended.top_k}`;
    } else {
      badge.textContent = 'Оптимальный профиль подбирается автоматически';
    }
  }

  function applyOptimalProfileForModel(modelObj, notify = false) {
    if (!modelObj || !modelObj.recommended) return;
    const opt = modelObj.recommended;
    state.params.context_length = opt.context_length;
    state.params.gpu_offload = String(opt.gpu_layers);
    state.params.kv_cache = opt.kv_cache;
    state.params.flash_attn = opt.flash_attn !== false;
    state.params.threads = opt.threads || 6;
    state.params.batch_size = opt.batch_size || 2048;
    state.params.ubatch_size = opt.ubatch_size || 512;
    state.params.temperature = opt.temperature;
    state.params.top_p = opt.top_p;
    state.params.top_k = opt.top_k;
    state.params.repeat_penalty = opt.repeat_penalty;
    saveParams();
    syncParamsUI();
    updateOptimalBadge();
    updateContextMeter();
    if (notify) {
      showToast(`⚡ Авто-профиль: ${opt.label}`, 2400);
    }
  }

  async function loadSelectedModel() {
    if (!state.selectedModel) {
      showToast('Выбери GGUF-модель в списке сверху');
      return false;
    }
    if (state.loadingModel) return false;

    const selObj = getSelectedModelObj();
    if (state.params.auto_optimize !== false && selObj && selObj.recommended) {
      applyOptimalProfileForModel(selObj, false);
    }

    state.loadingModel = true;
    const status = $('load-status');
    const btn = $('btn-load-model');
    const quickBtn = $('btn-quick-load');
    const unloadBtn = $('btn-quick-unload');
    if (btn) btn.disabled = true;
    if (quickBtn) { quickBtn.classList.remove('hidden'); quickBtn.disabled = true; quickBtn.textContent = 'Загрузка...'; }
    if (unloadBtn) unloadBtn.classList.add('hidden');
    $('server-dot').className = 'dot loading';
    $('server-status-text').textContent = 'Загрузка...';
    status.textContent = `Загрузка ${state.selectedModel} (${formatNum(state.params.context_length)} ctx, -ngl ${state.params.gpu_offload}, KV ${state.params.kv_cache})...`;
    startLoadProgressPolling(state.selectedModel);

    try {
      const r = await fetch('/api/models/load', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: state.selectedModel,
          context_length: state.params.context_length,
          gpu_layers: state.params.gpu_offload,
          kv_cache: state.params.kv_cache,
          flash_attn: state.params.flash_attn,
          threads: state.params.threads || 6,
          batch_size: state.params.batch_size || 2048,
          ubatch_size: state.params.ubatch_size || 512
        })
      });
      const d = await r.json();
      if (d.ok) {
        const layersInfo = d.offloadedLayers ? ` · GPU ${d.offloadedLayers}/${d.totalLayers || '?'}` : '';
        status.textContent = `Загружена! ${formatNum(d.context_length)} ctx${layersInfo}`;
        showLoadBanner(state.selectedModel, `Готово!${layersInfo}`, 100, 0, '');
        setTimeout(hideLoadBanner, 700);
        showToast(`${state.selectedModel} загружена${layersInfo}!`, 2800);
        await refreshStatus();
        return true;
      } else {
        hideLoadBanner();
        status.textContent = 'Ошибка: ' + (d.error || 'не удалось загрузить');
        showToast('Ошибка загрузки: ' + (d.error || ''), 5000);
        await refreshStatus();
        return false;
      }
    } catch (e) {
      hideLoadBanner();
      status.textContent = 'Ошибка: ' + e.message;
      showToast('Ошибка: ' + e.message, 4500);
      return false;
    } finally {
      state.loadingModel = false;
      if (btn) btn.disabled = false;
      if (quickBtn) quickBtn.disabled = false;
      renderModelSelect();
    }
  }

  // === 1-Click Pip Package Detection & Install Bar ===
  const PY_IMPORT_TO_PYPI = {
    cv2: 'opencv-python',
    pil: 'pillow',
    bs4: 'beautifulsoup4',
    yaml: 'pyyaml',
    sklearn: 'scikit-learn',
    dotenv: 'python-dotenv',
    crypto: 'pycryptodome',
    serial: 'pyserial',
    win32api: 'pywin32',
    win32gui: 'pywin32',
    win32con: 'pywin32',
    fitz: 'pymupdf',
    docx: 'python-docx',
    telegram: 'python-telegram-bot',
    aiohttp_socks: 'aiohttp-socks',
    dateutil: 'python-dateutil',
    skimage: 'scikit-image',
    wx: 'wxPython'
  };

  function mapImportToPypi(modName) {
    const root = String(modName || '').split('.')[0].trim();
    if (!root || !/^[a-zA-Z0-9_-]+$/.test(root)) return '';
    return PY_IMPORT_TO_PYPI[root.toLowerCase()] || root;
  }

  function extractPipCommands(text) {
    if (!text) return [];
    const results = [];
    const re = /(?:python3?|py)?\s*(?:-m\s+)?pip3?\s+install\s+([^\r\n`"';&|<>()]+)/gi;
    let m;
    while ((m = re.exec(String(text))) !== null) {
      const tail = (m[1] || '').trim();
      const rawToks = tail.split(/\s+/).filter(Boolean);
      const pkgs = [];
      for (const tok of rawToks) {
        const clean = tok.replace(/^["']|["',.;:!?]+$/g, '');
        if (!clean) continue;
        if (/^(-U|--upgrade|--pre|--no-cache-dir|--user)$/i.test(clean)) continue;
        if (clean.startsWith('-')) break;
        if (/^[a-zA-Z0-9][a-zA-Z0-9._\-\[\],<>=!~]*$/.test(clean) && !/^(и|или|для|в|на|через|потом|затем|пакет|библиотек)$/i.test(clean)) {
          pkgs.push(clean);
        } else {
          break;
        }
      }
      if (pkgs.length > 0) {
        results.push({ packages: pkgs, cmd: `pip install ${pkgs.join(' ')}` });
      }
    }
    return results;
  }

  function extractMissingPyModules(text) {
    if (!text) return [];
    const out = new Set();
    const re = /No module named ['"]([a-zA-Z0-9_.-]+)['"]/gi;
    let m;
    while ((m = re.exec(String(text))) !== null) {
      const pkg = mapImportToPypi(m[1]);
      if (pkg) out.add(pkg);
    }
    return Array.from(out);
  }

  function renderPipInstallBarHtml(msgContent, toolCalls) {
    const pkgSet = new Set();
    for (const c of extractPipCommands(msgContent || '')) {
      for (const p of c.packages) pkgSet.add(p);
    }
    if (Array.isArray(toolCalls)) {
      for (const tc of toolCalls) {
        if (!tc || !tc.resultText) continue;
        for (const p of extractMissingPyModules(tc.resultText)) pkgSet.add(p);
      }
    }
    const pkgs = Array.from(pkgSet);
    if (pkgs.length === 0) return '';
    const joined = pkgs.join(' ');
    const safeJoined = escapeHtml(joined);
    return `
      <div class="pip-install-bar" data-pip-bar="${safeJoined}">
        <div class="pip-install-row">
          <span class="pip-install-cmd">${uiIco('box')}<span>pip install ${safeJoined}</span></span>
          <button class="art-btn pip" data-pip-pkgs="${safeJoined}">${uiIco('download')}<span>Установить сейчас</span></button>
        </div>
        <div class="pip-install-log hidden"></div>
      </div>
    `;
  }

  // === Interactive Chat Workspace File Cards (.py / .html / .js / .svg) ===
  function extractArtifactFiles(toolCalls) {
    if (!Array.isArray(toolCalls) || toolCalls.length === 0) return [];
    const byFile = new Map();
    for (const tc of toolCalls) {
      if (!tc || tc.status === 'running' || !tc.resultText) continue;
      if (tc.name !== 'create_and_run_file' && tc.name !== 'run_workspace_file' && tc.name !== 'build_exe') continue;
      try {
        const obj = JSON.parse(tc.resultText);
        if (obj && obj.artifact_file && obj.filename) {
          byFile.set(obj.filename, obj);
        }
      } catch {}
    }
    return Array.from(byFile.values());
  }

  function renderArtifactFilesHtml(toolCalls, isStreaming = false) {
    const files = extractArtifactFiles(toolCalls);
    if (files.length === 0) return '';
    return (
      '<div class="artifact-cards-wrap">' +
      files
        .map((f) => {
          const ext = String(f.ext || '').toLowerCase();
          const isHtml = ext === '.html' || ext === '.htm' || ext === '.svg';
          const isPy = ext === '.py';
          const isBat = ext === '.bat' || ext === '.cmd';
          const isExe = ext === '.exe';
          const isJs = ext === '.js' || ext === '.mjs' || ext === '.cjs';
          const icon = isPy ? uiIco('code', 'sm') : isHtml ? uiIco('globe', 'sm') : isBat ? uiIco('terminal', 'sm') : isExe ? uiIco('box', 'sm') : isJs ? uiIco('bolt', 'sm') : uiIco('file', 'sm');
          const safeFile = escapeHtml(f.filename);
          const safeUrl = escapeHtml(f.preview_url || `/api/workspace/file/${encodeURIComponent(f.filename)}`);
          const ok = f.ok !== false;
          const badge = ok
            ? `<span class="artifact-badge ok">✓ ${isHtml ? 'Готов к просмотру' : isExe ? `Готов (${f.size_mb || '?'} МБ)` : 'Код 0 · Работает'}</span>`
            : `<span class="artifact-badge err">✕ Ошибка${f.exit_code !== undefined ? ' (' + f.exit_code + ')' : ''}</span>`;

          const showPreviewDefault = isHtml && ok && !isStreaming;
          const actions = [];
          if (isHtml) {
            actions.push(`<button class="art-btn run" data-art-act="preview" data-file="${safeFile}" data-url="${safeUrl}">${showPreviewDefault ? '▾ Скрыть' : uiIco('play') + '<span>Предпросмотр</span>'}</button>`);
            actions.push(`<a class="art-btn" href="${safeUrl}" target="_blank" rel="noopener">↗ В окне</a>`);
          }
          if (isPy || isJs || isBat || isExe) {
            actions.push(`<button class="art-btn run" data-art-act="run" data-file="${safeFile}">${uiIco('play')}<span>Запустить</span></button>`);
          }
          if (isPy || isBat) {
            actions.push(`<button class="art-btn" data-art-act="cmd" data-file="${safeFile}" title="Запустить в интерактивном окне CMD">${uiIco('terminal')}<span>CMD</span></button>`);
          }
          if (isExe || isBat) {
            actions.push(`<button class="art-btn" data-art-act="reveal" data-file="${safeFile}" title="Показать файл в Проводнике">${uiIco('folder')}<span>В папке</span></button>`);
          }
          if (!isExe) {
            actions.push(`<button class="art-btn" data-art-act="code" data-file="${safeFile}">${uiIco('code')}<span>Код</span></button>`);
            actions.push(`<button class="art-btn" data-art-act="copy" data-file="${safeFile}" title="Копировать код">${uiIco('copy')}</button>`);
          }
          actions.push(`<a class="art-btn" href="${safeUrl}?download=1" download title="Скачать файл">${uiIco('download')}</a>`);
          if (!ok) {
            actions.push(`<button class="art-btn fix" data-art-act="fix" data-file="${safeFile}">${uiIco('wrench')}<span>Исправить ИИ</span></button>`);
          }

          let consoleHtml = '';
          const outText = [f.note || '', f.stdout || ''].filter(Boolean).join('\n').trim();
          const errText = (f.stderr || f.error || '').trim();
          if (outText || errText) {
            const dur = f.duration_ms ? ` · ${(f.duration_ms / 1000).toFixed(2)}с` : '';
            consoleHtml = `
              <div class="artifact-console" data-art-console="${safeFile}">
                <div class="con-meta">Консоль${dur}</div>
                ${outText ? `<div class="con-ok">${escapeHtml(outText)}</div>` : ''}
                ${errText ? `<div class="con-err">${escapeHtml(errText)}</div>` : ''}
              </div>
            `;
          } else {
            consoleHtml = `<div class="artifact-console hidden" data-art-console="${safeFile}"></div>`;
          }

          const previewHtml = isHtml
            ? `<div class="artifact-preview-wrap ${showPreviewDefault ? '' : 'hidden'}" data-art-preview="${safeFile}">${
                showPreviewDefault
                  ? `<iframe class="artifact-iframe" src="${safeUrl}?t=${Date.now()}" sandbox="allow-scripts allow-forms allow-modals allow-pointer-lock allow-same-origin"></iframe>`
                  : ''
              }</div>`
            : '';

          return `
            <div class="artifact-card ${ok ? 'is-ok' : 'is-error'}" data-art-file="${safeFile}">
              <div class="artifact-head">
                <div class="artifact-title-row">
                  <span>${icon}</span>
                  <span class="artifact-name">${safeFile}</span>
                  ${badge}
                </div>
                <div class="artifact-actions">${actions.join('')}</div>
              </div>
              ${previewHtml}
              <pre class="artifact-code-wrap hidden" data-art-code="${safeFile}"></pre>
              ${consoleHtml}
            </div>
          `;
        })
        .join('') +
      '</div>'
    );
  }

  // === User MCP Tools (loaded directly from mcp.json) ===
  const toolsState = {
    servers: [],
    source: '',
    masterEnabled: localStorage.getItem('eye_studio_mcp_master') !== '0',
    autoMode: localStorage.getItem('eye_studio_mcp_auto') !== '0',
    lastAutoServers: null,
    disabledServers: {},
    disabledTools: {}
  };
  try {
    toolsState.disabledServers = JSON.parse(localStorage.getItem('eye_studio_mcp_dis_srv') || '{}');
    toolsState.disabledTools = JSON.parse(localStorage.getItem('eye_studio_mcp_dis_tool') || '{}');
  } catch {}

  function saveToolsPrefs() {
    localStorage.setItem('eye_studio_mcp_master', toolsState.masterEnabled ? '1' : '0');
    localStorage.setItem('eye_studio_mcp_auto', toolsState.autoMode ? '1' : '0');
    localStorage.setItem('eye_studio_mcp_dis_srv', JSON.stringify(toolsState.disabledServers));
    localStorage.setItem('eye_studio_mcp_dis_tool', JSON.stringify(toolsState.disabledTools));
  }

  function isToolEnabled(srvName, toolId) {
    if (toolsState.disabledServers[srvName]) return false;
    if (toolsState.disabledTools[toolId]) return false;
    return true;
  }

  function selectAutoToolServers(userText, chat) {
    const t = String(userText || '').toLowerCase();
    const connectedNames = new Set(toolsState.servers.filter((s) => s.status === 'connected').map((s) => s.name));
    const picked = new Set();

    // Check which server was used in the immediately previous assistant turn for smooth follow-ups
    let prevServer = '';
    let prevHadGenImage = false;
    if (chat && Array.isArray(chat.messages)) {
      for (let i = chat.messages.length - 1; i >= 0; i--) {
        const m = chat.messages[i];
        if (m.role === 'assistant') {
          if (Array.isArray(m.visionGeneratedImages) && m.visionGeneratedImages.length > 0) {
            prevHadGenImage = true;
          }
          if (Array.isArray(m.toolCalls) && m.toolCalls.length > 0) {
            const lastName = m.toolCalls[m.toolCalls.length - 1].name;
            for (const s of toolsState.servers) {
              if ((s.tools || []).some((tool) => tool.name === lastName)) {
                prevServer = s.name;
                break;
              }
            }
          }
          break;
        }
      }
    }

    const explicitImgGenRe = /нарису|сгенерир|генерац|перерису|дорису|inpaint|img2img|pony|пони|dreamshaper|sdxl|отредактируй.*(фото|картин)|сделай\s+картин|создай\s+(картин|изображ|арт)|фурри|furry|3d.*рендер|рендер.*3d/i;

    const rules = [
      {
        srv: 'image-gen',
        re: /картинк|изображен|нарису|сгенерир|генерац|арт\b|фурри|furry|пони|pony|dreamshaper|sdxl|обои|аватар|обложк|перерису|дорису|inpaint|img2img|отредактируй.*фото|портрет|3d.*рендер|рендер.*3d|очки.*на|к\s+этому.*изображ|добавь.*на\s+картин|измени.*картин|иллюстрац|силуэт|логотип|векторн|ч[\/\\]б|черно[- ]?бел/i
      },
      {
        srv: 'code-studio',
        re: /\.py\b|\.bat\b|\.cmd\b|\.exe\b|\.html?\b|\.js\b|\.css\b|\.svg\b|батник|экзешник|скомпилир|собери\s+exe|сделай\s+exe|скрипт|сделай\s+файл|создай\s+файл|напиши.*программ|напиши.*код|напиши.*сайт|сделай.*сайт|страниц[уае]|веб[- ]?прилож|игру\b|мини[- ]?игр|калькулятор|python|питон|html|javascript|запусти\s+код|проверь\s+код|исправь\s+ошибк|traceback|ascii|аски|псевдографик|баннер|рисунок.*символ/i
      },
      {
        srv: 'web-search',
        re: /интернет|инет[аеу]?|в\s+сети|погугл|гугл|яндекс|поищи|найди|найти|поиск|новост|погод|курс\s+(доллар|евро|рубл|биткоин|валют)|актуальн|сегодня|вчера|2025|2026|ссылк|https?:\/\/|что\s+вышло|кто\s+такой|сколько\s+стоит|цена|картинки\s+в\s+(интернете|инете|сети)|фото\s+из\s+(интернета|инета|сети)|поиск\s+картинок|покажи\s+фото|прикрепи\s+(фото|картин)/i
      },
      {
        srv: 'filesystem',
        re: /[a-z]:\\|рабоч(ий|его|ем)\s+стол|desktop|папк[уаеи]|директори|каталог|прочитай\s+файл|открой\s+файл|список\s+файл|удали\s+файл|переименуй|на\s+диске|в\s+папке/i
      },
      {
        srv: 'pc-explorer',
        re: /процесс|диспетчер|vram|gpu|cpu|видеокарт|память\s+пк|сколько\s+места|диск\s+[cd]|что\s+запущено|систем[аеу]\s+пк|характеристик|компьютер|порт[ы]?\s+\d/i
      },
      {
        srv: 'pc-worker',
        re: /терминал|консол|powershell|cmd\b|командную\s+строку|запусти\s+программ|открой\s+программ|реестр|скриншот\s+экран|выполни\s+команд/i
      },
      {
        srv: 'unity-blender',
        re: /unity|юнити|blender|блендер|\.blend\b|префаб|prefab|шейдер|shader|меш|mesh|сцен[уае]|3d\s*модел|c#\s*скрипт|monobehaviour|gameobject/i
      }
    ];

    for (const r of rules) {
      if (connectedNames.has(r.srv) && r.re.test(t)) {
        picked.add(r.srv);
      }
    }

    // Disambiguate: "найти в инете ... и добавить картинку" should use web-search (which has image_search!),
    // NOT image-gen, unless the user explicitly asked to generate/draw/edit an AI image!
    if (picked.has('web-search') && picked.has('image-gen') && !explicitImgGenRe.test(t) && !prevHadGenImage) {
      picked.delete('image-gen');
    }

    // Follow-up continuity: always keep image-gen active right after a generated image,
    // and keep previous tool server active during ongoing iterative edits!
    if (prevHadGenImage && connectedNames.has('image-gen')) {
      picked.add('image-gen');
    }
    if (prevServer && connectedNames.has(prevServer) && (picked.size === 0 || prevServer === 'image-gen' || prevServer === 'code-studio')) {
      const looksLikeFollowUp =
        t.length < 260 &&
        /добавь|убери|измени|поменяй|переделай|исправь|почини|запусти|проверь|повтори|ещё|еще|другой|другую|ярче|темнее|фон|цвет|размер|ошибк|не\s+работает|тоже|этом\s+же|эту\s+же|лучше|хуже|должн|не\s+должн|лишн|детал|полу|перья|глаз|лиц|уши|контур|урод|залуп|хует|фигн|переген|попробуй/i.test(t);
      if (looksLikeFollowUp) {
        picked.add(prevServer);
      }
    }

    return Array.from(picked);
  }

  function getEnabledToolSchemas(userText = '', chat = null) {
    if (!toolsState.masterEnabled) return { schemas: [], autoServers: null };
    const m = getSelectedModelObj();
    if (m && m.capabilities && m.capabilities.tools === false) return { schemas: [], autoServers: null };

    if (toolsState.autoMode) {
      const selected = selectAutoToolServers(userText, chat);
      toolsState.lastAutoServers = selected;
      const selectedSet = new Set(selected);
      const schemas = [];
      for (const s of toolsState.servers) {
        if (s.status !== 'connected' || !selectedSet.has(s.name)) continue;
        for (const t of s.tools || []) {
          if (!toolsState.disabledTools[t.id]) schemas.push(t.schema);
        }
      }
      renderToolsUI();
      return { schemas, autoServers: selected };
    }

    const schemas = [];
    for (const s of toolsState.servers) {
      if (s.status !== 'connected' || toolsState.disabledServers[s.name]) continue;
      for (const t of s.tools || []) {
        if (!toolsState.disabledTools[t.id]) schemas.push(t.schema);
      }
    }
    return { schemas, autoServers: null };
  }

  function renderToolsUI() {
    const list = $('tools-list');
    const master = $('tools-master-toggle');
    const autoChk = $('tools-auto-toggle');
    const autoPill = $('tools-auto-active');
    if (master) master.checked = toolsState.masterEnabled;
    if (autoChk) autoChk.checked = toolsState.autoMode;

    let enabledCount = 0;
    for (const s of toolsState.servers) {
      if (s.status !== 'connected' || toolsState.disabledServers[s.name]) continue;
      for (const t of s.tools || []) {
        if (!toolsState.disabledTools[t.id]) enabledCount++;
      }
    }
    const badge = $('tools-count-badge');
    if (badge) {
      if (!toolsState.masterEnabled) badge.textContent = 'выкл';
      else if (toolsState.autoMode) {
        const last = toolsState.lastAutoServers;
        badge.textContent = Array.isArray(last) ? `Авто · ${last.length}` : 'Авто';
      } else {
        badge.textContent = String(enabledCount);
      }
    }
    if (autoPill) {
      if (!toolsState.autoMode) autoPill.textContent = 'Ручной';
      else if (Array.isArray(toolsState.lastAutoServers)) {
        autoPill.textContent = toolsState.lastAutoServers.length ? toolsState.lastAutoServers.join(', ') : '0 (чат)';
      } else {
        autoPill.textContent = 'Активен';
      }
    }
    $('btn-tools-popover')?.classList.toggle('active', toolsState.masterEnabled && (toolsState.autoMode || enabledCount > 0));

    if (!list) return;
    list.innerHTML = '';

    if (toolsState.servers.length === 0) {
      list.innerHTML = '<div class="tg-empty">Подключение к MCP-серверам из mcp.json...</div>';
      return;
    }

    for (const s of toolsState.servers) {
      const box = document.createElement('div');
      box.className = 'mcp-server-box';
      const srvChecked = !toolsState.disabledServers[s.name];
      const dotCls = s.status === 'connected' ? 'online' : s.status === 'connecting' ? 'loading' : 'offline';
      const activeInSrv = (s.tools || []).filter((t) => isToolEnabled(s.name, t.id)).length;

      box.innerHTML = `
        <div class="mcp-server-head">
          <div class="mcp-server-left">
            <span class="dot ${dotCls}"></span>
            <span class="mcp-server-name">${escapeHtml(s.name)}</span>
            <span class="mcp-server-count">(${activeInSrv}/${s.toolCount})</span>
          </div>
          <input type="checkbox" class="mcp-srv-toggle" ${srvChecked ? 'checked' : ''} title="Включить/выключить весь MCP-сервер" />
        </div>
      `;

      box.querySelector('.mcp-srv-toggle').addEventListener('change', (e) => {
        if (e.target.checked) delete toolsState.disabledServers[s.name];
        else toolsState.disabledServers[s.name] = true;
        saveToolsPrefs();
        renderToolsUI();
      });

      if (s.error) {
        const errEl = document.createElement('div');
        errEl.className = 'mcp-err-line';
        errEl.textContent = s.error;
        box.appendChild(errEl);
      } else if (s.tools && s.tools.length > 0) {
        const det = document.createElement('details');
        det.className = 'mcp-server-details';
        det.innerHTML = `<summary>Инструменты (${s.tools.length})</summary><div class="mcp-tools-sublist"></div>`;
        const sub = det.querySelector('.mcp-tools-sublist');
        for (const t of s.tools) {
          const checked = isToolEnabled(s.name, t.id);
          const lbl = document.createElement('label');
          lbl.className = 'mcp-tool-row';
          lbl.title = t.description || t.name;
          lbl.innerHTML = `<input type="checkbox" ${checked ? 'checked' : ''} ${!srvChecked ? 'disabled' : ''} /><span>${escapeHtml(t.name)}</span>`;
          lbl.querySelector('input').addEventListener('change', (e) => {
            if (e.target.checked) delete toolsState.disabledTools[t.id];
            else toolsState.disabledTools[t.id] = true;
            saveToolsPrefs();
            renderToolsUI();
          });
          sub.appendChild(lbl);
        }
        box.appendChild(det);
      }
      list.appendChild(box);
    }
  }

  async function loadToolsCatalog() {
    try {
      const r = await fetch('/api/tools');
      const d = await r.json();
      toolsState.servers = Array.isArray(d.servers) ? d.servers : [];
      toolsState.source = d.source || '';
      renderToolsUI();
    } catch {}
  }

  function renderToolCallsHtml(toolCalls) {
    if (!Array.isArray(toolCalls) || toolCalls.length === 0) return '';
    return (
      '<div class="tool-calls-wrap">' +
      toolCalls
        .map((tc) => {
          const isRun = tc.status === 'running';
          const statusTxt = isRun ? 'выполняется...' : `✓ ${tc.durationMs ? (tc.durationMs / 1000).toFixed(2) + 'с' : 'готово'}`;
          const visionBadge = tc.visionSeen
            ? `<span class="tool-vision-badge" title="Vision-модель увидела сгенерированное изображение">${uiIco('eye')}<span>видит</span></span>`
            : '';
          const argsPreview = tc.argsRaw ? tc.argsRaw.slice(0, 72) : '';
          const bodyText =
            `Аргументы:\n${tc.argsPretty || tc.argsRaw || '{}'}\n\nРезультат:\n${tc.resultText || (isRun ? '...' : '')}`;
          return `
            <details class="tool-call-card ${isRun ? 'running' : 'done'}">
              <summary>
                <span class="tool-call-summary-left">${uiIco('wrench')}<strong>${escapeHtml(tc.name)}</strong><span style="color:var(--text-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(argsPreview)}</span></span>
                <span class="tool-call-status">${visionBadge}${escapeHtml(statusTxt)}</span>
              </summary>
              <div class="tool-call-body">${escapeHtml(bodyText)}</div>
            </details>
          `;
        })
        .join('') +
      '</div>'
    );
  }

  async function loadPresets() {
    try {
      const res = await fetch('/api/presets');
      const data = await res.json();
      state.presets = data.presets || [];
      const sel = $('preset-select');
      sel.innerHTML = '<option value="">— Выбрать пресет —</option>';
      for (const p of state.presets) {
        const opt = document.createElement('option');
        opt.value = p.id;
        const ctx = p.context_length ? ` (${Math.round(p.context_length / 1024)}K)` : '';
        opt.textContent = `${p.name}${ctx}`;
        sel.appendChild(opt);
      }
    } catch {}
  }

  // === Chat Generation with Auto-Load (JIT), Streaming, Real llama.cpp tok/s & TTFT ===
  async function sendMessage() {
    if (state.generating || state.loadingModel) return;
    const input = $('prompt-input');
    const text = input.value.trim();
    if (!text && state.pendingImages.length === 0) return;

    if (!state.selectedModel) {
      showToast('Сначала выбери GGUF-модель в верхнем списке');
      return;
    }

    // JIT auto-load if selected model isn't loaded yet!
    if (state.engineStatus !== 'ready' || !state.loadedModel || state.loadedModel.id !== state.selectedModel) {
      const ok = await loadSelectedModel();
      if (!ok) return;
    }

    const chat = getActiveChat();
    if (!chat) return;

    if (chat.messages.length === 0 && text) {
      chat.title = text.slice(0, 44) + (text.length > 44 ? '…' : '');
    }

    const userMsg = {
      role: 'user',
      content: text,
      images: [...state.pendingImages]
    };
    chat.messages.push(userMsg);
    input.value = '';
    autoResizeTextarea();
    state.pendingImages = [];
    renderAttachments();
    $('draft-tokens').textContent = '~0 tok';

    persistChats();
    renderChatList();
    renderMessages();
    await generateReply();
  }

  async function generateReply() {
    const chat = getActiveChat();
    if (!chat) return;

    state.generating = true;
    state.abortController = new AbortController();
    $('btn-send').classList.add('hidden');
    $('btn-stop').classList.remove('hidden');
    window.EyeEngine.setMode('thinking');
    if (typeof updateAfkStatus === 'function') updateAfkStatus('generating');

    // Build OpenAI messages payload
    const visionActive = isActiveModelVision();
    const apiMessages = [];
    if (state.params.system_prompt && state.params.system_prompt.trim()) {
      apiMessages.push({ role: 'system', content: state.params.system_prompt.trim() });
    }
    // Keep at most the latest 2 previously generated vision references in chat history
    let lastGenMsgIdx = -1;
    if (visionActive) {
      for (let idx = chat.messages.length - 1; idx >= 0; idx--) {
        if (chat.messages[idx].role === 'assistant' && Array.isArray(chat.messages[idx].visionGeneratedImages) && chat.messages[idx].visionGeneratedImages.length > 0) {
          lastGenMsgIdx = idx;
          break;
        }
      }
    }
    for (let idx = 0; idx < chat.messages.length; idx++) {
      const m = chat.messages[idx];
      if (m.role === 'user' && Array.isArray(m.images) && m.images.length > 0) {
        if (visionActive) {
          const parts = [];
          if (m.content) parts.push({ type: 'text', text: m.content });
          for (const img of m.images) {
            parts.push({ type: 'image_url', image_url: { url: img } });
          }
          apiMessages.push({ role: 'user', content: parts });
        } else {
          const fallbackText = (m.content ? m.content + '\n' : '') + `[Пользователь прикрепил ${m.images.length} изобр., но у текущей модели не активен Vision]`;
          apiMessages.push({ role: 'user', content: fallbackText });
        }
      } else {
        apiMessages.push({ role: m.role, content: m.content });
        if (visionActive && idx === lastGenMsgIdx && Array.isArray(m.visionGeneratedImages) && m.visionGeneratedImages.length > 0) {
          const items = m.visionGeneratedImages.slice(0, 2).map((entry) =>
            typeof entry === 'string' ? { url: entry, path: '' } : { url: entry.url, path: entry.path || '' }
          );
          // Fallback: pull exact local_path from toolCalls if not stored on older messages
          if (items.every((it) => !it.path) && Array.isArray(m.toolCalls)) {
            const paths = [];
            for (const tc of m.toolCalls) {
              for (const p of extractGeneratedImageSources(tc.name, tc.resultText)) paths.push(p);
            }
            items.forEach((it, i) => { if (!it.path && paths[i]) it.path = paths[i]; });
          }
          const pathHint = items
            .map((it) => it.path)
            .filter(Boolean)
            .join(', ');
          const ctxText = pathHint
            ? `[Контекст Vision: сгенерированное ранее изображение из предыдущего шага. Файл на диске: ${pathHint}. Если пользователь просит изменить/дорисовать ЭТО ЖЕ изображение, обязательно используй инструмент edit_image с input_image="${items.find((it) => it.path)?.path || pathHint}" (и mask_box=[x1,y1,x2,y2] для локальных деталей вроде очков/шляпы/лица), а НЕ generate_image с нуля!]`
            : '[Контекст Vision: сгенерированное ранее изображение из предыдущего шага]';
          const refParts = [
            { type: 'text', text: ctxText },
            ...items.filter((it) => it.url).map((it) => ({ type: 'image_url', image_url: { url: it.url } }))
          ];
          apiMessages.push({ role: 'user', content: refParts });
        }
      }
    }

    const assistantMsg = {
      role: 'assistant',
      model: state.selectedModel,
      content: '',
      thinking: '',
      toolCalls: [],
      isThinkingOpen: false,
      thinkSeconds: 0,
      streaming: true,
      stats: { tps: 0, ttft_ms: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, duration_s: 0 }
    };
    chat.messages.push(assistantMsg);
    const msgIdx = chat.messages.length - 1;
    const container = $('messages');
    const msgNode = createMessageNode(assistantMsg, msgIdx);
    container.appendChild(msgNode);
    container.scrollTop = container.scrollHeight;

    const lastUserMsg = [...chat.messages].reverse().find((m) => m.role === 'user');
    const { schemas: enabledTools, autoServers } = getEnabledToolSchemas(lastUserMsg ? lastUserMsg.content : '', chat);
    if (Array.isArray(autoServers)) {
      assistantMsg.autoToolsUsed = autoServers;
    }

    // Concise behavioral hints so local models use two-step Forge startup & code-studio tools reliably
    const toolHints = [];
    const hasCodeStudio = enabledTools.some((t) => {
      const n = t?.function?.name || '';
      return n === 'create_and_run_file' || n === 'make_ascii_art' || n === 'draw_ascii_canvas';
    });
    if (hasCodeStudio) {
      toolHints.push(
        '[Инструменты code-studio активны: 1) Для .py/.bat/.html/.js файлов — ОБЯЗАТЕЛЬНО вызывай create_and_run_file(filename, content, run=True). 2) Если пользователь просит собрать .exe — вызывай build_exe(source_py, source_code, exe_name, windowed). 3) При ошибке в stderr исправь код и перепроверь. 4) Для ASCII-арта вызывай make_ascii_art(subject=...) и вставляй результат дословно.]'
      );
    }
    const hasImageGen = enabledTools.some((t) => {
      const n = t?.function?.name || '';
      return n === 'generate_image' || n === 'edit_image' || n === 'start_image_generator';
    });
    if (hasImageGen) {
      toolHints.push(
        '[Инструменты image-gen активны: ПЕРЕД вызовом generate_image или edit_image ВСЕГДА сначала вызови start_image_generator(model=...) (например, "DreamShaperXL_Turbo" или "ponyDiffusionV6XL") и дождись ответа ready=true — это запустит и прогреет WebUI Forge без таймаута. Только ПОСЛЕ получения ready=true вызывай generate_image или edit_image!]'
      );
    }
    const hasWebSearch = enabledTools.some((t) => {
      const n = t?.function?.name || '';
      return n === 'web_search' || n === 'image_search' || n === 'news_search';
    });
    if (hasWebSearch) {
      toolHints.push(
        '[Инструменты web-search активны: для поиска информации используй web_search, а если пользователь просит добавить/показать реальную картинку из интернета — вызови image_search и вставь найденную картинку через Markdown ![описание](URL) (Eye Studio отобразит её прямо в чате).]'
      );
    }
    if (toolHints.length > 0) {
      const combinedHint = toolHints.join('\n');
      if (apiMessages.length > 0 && apiMessages[0].role === 'system') {
        apiMessages[0] = { role: 'system', content: apiMessages[0].content + '\n\n' + combinedHint };
      } else {
        apiMessages.unshift({ role: 'system', content: combinedHint });
      }
    }

    const tStart = performance.now();
    let tFirstToken = 0;
    let thinkSegStart = 0;
    let thinkAccumMs = 0;
    let rawAccum = '';
    let explicitReasoningAccum = '';
    let activeStreamTools = [];
    let isCurrentlyThinking = false;
    let chunkCount = 0;
    let serverUsage = null;
    let serverStats = null;
    let lastRenderTs = 0;

    function pauseThinkTimer(now = performance.now()) {
      if (thinkSegStart) {
        thinkAccumMs += Math.max(0, now - thinkSegStart);
        thinkSegStart = 0;
      }
    }

    function refreshLiveNode(force = false) {
      const now = performance.now();
      if (!force && now - lastRenderTs < 45) return;
      lastRenderTs = now;

      const parsed = splitThinking(rawAccum, explicitReasoningAccum);
      assistantMsg.thinking = parsed.thinking;
      assistantMsg.content = parsed.content;
      assistantMsg.isThinkingOpen = parsed.isThinkingOpen || isCurrentlyThinking;

      if (assistantMsg.isThinkingOpen) {
        if (!thinkSegStart) thinkSegStart = now;
        assistantMsg.thinkSeconds = (thinkAccumMs + (now - thinkSegStart)) / 1000;
        window.EyeEngine.setMode('thinking');
      } else {
        pauseThinkTimer(now);
        assistantMsg.thinkSeconds = thinkAccumMs / 1000;
        if (tFirstToken) window.EyeEngine.setMode('streaming');
      }

      const elapsedGen = tFirstToken ? Math.max(0.05, (now - tFirstToken) / 1000) : 0;
      const streamingToolsChars = activeStreamTools.reduce((acc, tc) => acc + (tc?.function?.arguments?.length || 0), 0);
      const estCompletion = serverUsage?.completion_tokens || Math.max(chunkCount, estimateTokens(rawAccum + explicitReasoningAccum) + Math.ceil(streamingToolsChars / 3.2));
      const tps = serverStats?.tokens_per_second || (elapsedGen > 0 ? estCompletion / elapsedGen : 0);

      assistantMsg.stats = {
        tps,
        ttft_ms: tFirstToken ? tFirstToken - tStart : 0,
        prompt_tokens: serverUsage?.prompt_tokens || computeChatContextTokens({ messages: chat.messages.slice(0, -1) }),
        completion_tokens: estCompletion,
        total_tokens: serverUsage?.total_tokens || (computeChatContextTokens({ messages: chat.messages.slice(0, -1) }) + estCompletion),
        duration_s: (now - tStart) / 1000
      };

      // Update top bar live telemetry
      if (tps > 0) $('stat-tps').textContent = `${tps.toFixed(1)} tok/s`;
      if (assistantMsg.stats.ttft_ms > 0) {
        $('stat-ttft').textContent =
          assistantMsg.stats.ttft_ms >= 1000
            ? `${(assistantMsg.stats.ttft_ms / 1000).toFixed(2)}s`
            : `${Math.round(assistantMsg.stats.ttft_ms)}ms`;
      }
      updateContextMeter(assistantMsg.stats.total_tokens);

      // Update bubble DOM smoothly
      const bubble = msgNode.querySelector('.msg-bubble');
      let thinkHtml = '';
      if (assistantMsg.thinking) {
        const lbl = assistantMsg.isThinkingOpen
          ? `Думает… (${assistantMsg.thinkSeconds.toFixed(1)}с)`
          : `Размышления (${assistantMsg.thinkSeconds.toFixed(1)}с)`;
        thinkHtml = `<details class="think-box" ${assistantMsg.isThinkingOpen ? 'open' : ''}><summary>${lbl}</summary><div class="think-content">${escapeHtml(assistantMsg.thinking)}</div></details>`;
      }

      // Include live in-progress streaming tool_calls so user sees code/args being written in real time!
      const liveToolCards = [...assistantMsg.toolCalls];
      for (const stc of activeStreamTools) {
        if (!stc || !stc.function?.name) continue;
        liveToolCards.push({
          id: stc.id,
          name: stc.function.name,
          argsRaw: `пишет аргументы (${(stc.function.arguments || '').length} симв.)...`,
          argsPretty: stc.function.arguments || '',
          status: 'running',
          durationMs: 0,
          resultText: 'Модель формирует вызов инструмента...'
        });
      }
      const toolsHtml = renderToolCallsHtml(liveToolCards);
      const artifactCardsHtml = renderArtifactFilesHtml(assistantMsg.toolCalls, assistantMsg.streaming);
      const pipBarHtml = !assistantMsg.streaming ? renderPipInstallBarHtml(assistantMsg.content, assistantMsg.toolCalls) : '';
      const toolGalleryHtml = extractToolResultImages(assistantMsg.toolCalls, assistantMsg.content);
      const autoTagHtml = Array.isArray(assistantMsg.autoToolsUsed)
        ? `<div class="msg-auto-tools-tag">${uiIco('bolt')}<span>${
            assistantMsg.autoToolsUsed.length > 0 ? escapeHtml(assistantMsg.autoToolsUsed.join(', ')) : 'без инструментов'
          }</span></div>`
        : '';
      bubble.innerHTML = `${autoTagHtml}${thinkHtml}${toolsHtml}${artifactCardsHtml}${toolGalleryHtml}<div class="md">${renderMarkdown(assistantMsg.content || (assistantMsg.streaming ? '▍' : ''))}</div>${pipBarHtml}`;
      msgNode.querySelector('.msg-metrics').innerHTML = formatMetricsHtml(assistantMsg.stats);

      // Keep thinking box scrolled to bottom while actively thinking
      if (assistantMsg.isThinkingOpen) {
        const tcEl = bubble.querySelector('.think-content');
        if (tcEl) tcEl.scrollTop = tcEl.scrollHeight;
      }

      // Auto-scroll chat if near bottom
      if (container.scrollHeight - container.scrollTop - container.clientHeight < 140) {
        container.scrollTop = container.scrollHeight;
      }
    }

    try {
      const MAX_TOOL_ROUNDS = 10;
      const seenCallCounts = new Map();
      for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
        const payload = {
          model: state.selectedModel,
          messages: apiMessages,
          stream: true,
          stream_options: { include_usage: true },
          temperature: Number(state.params.temperature),
          top_p: Number(state.params.top_p),
          repeat_penalty: Number(state.params.repeat_penalty)
        };
        if (Number(state.params.top_k) > 0) payload.top_k = Number(state.params.top_k);
        if (Number(state.params.max_tokens) > 0) payload.max_tokens = Number(state.params.max_tokens);
        if (enabledTools.length > 0) {
          payload.tools = enabledTools;
          payload.tool_choice = 'auto';
        }

        const resp = await fetch('/llm/v1/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: state.abortController.signal
        });

        if (!resp.ok) {
          const errText = await resp.text();
          let msg = `HTTP ${resp.status}`;
          try {
            const j = JSON.parse(errText);
            msg = j.error?.message || j.error || msg;
          } catch {
            if (errText) msg = errText.slice(0, 200);
          }
          throw new Error(msg);
        }

        const reader = resp.body.getReader();
        const decoder = new TextDecoder('utf-8');
        let buffer = '';
        let roundContent = '';
        const roundToolCalls = [];
        activeStreamTools = roundToolCalls;
        isCurrentlyThinking = false;

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() || '';

          for (const rawLine of lines) {
            const line = rawLine.trim();
            if (!line.startsWith('data:')) continue;
            const dataStr = line.slice(5).trim();
            if (dataStr === '[DONE]') continue;
            try {
              const json = JSON.parse(dataStr);
              if (json.usage) serverUsage = json.usage;
              if (json.stats) serverStats = json.stats;
              if (json.timings) {
                serverStats = {
                  tokens_per_second: json.timings.predicted_per_second || 0,
                  prompt_ms: json.timings.prompt_ms || 0
                };
                if (!serverUsage && (json.timings.prompt_n || json.timings.predicted_n)) {
                  const pn = json.timings.prompt_n || 0;
                  const cn = json.timings.predicted_n || 0;
                  serverUsage = { prompt_tokens: pn, completion_tokens: cn, total_tokens: pn + cn };
                }
              }
              const delta = json.choices?.[0]?.delta;
              if (delta) {
                const rDelta = delta.reasoning_content || delta.reasoning || '';
                const cDelta = delta.content || '';
                if (rDelta || cDelta) {
                  if (!tFirstToken) tFirstToken = performance.now();
                  chunkCount++;
                  window.EyeEngine.pulseToken();
                }
                if (rDelta) {
                  isCurrentlyThinking = true;
                  explicitReasoningAccum += rDelta;
                }
                if (cDelta) {
                  isCurrentlyThinking = false;
                  roundContent += cDelta;
                  rawAccum += cDelta;
                }
                if (Array.isArray(delta.tool_calls)) {
                  isCurrentlyThinking = false;
                  if (!tFirstToken) tFirstToken = performance.now();
                  chunkCount++;
                  window.EyeEngine.pulseToken();
                  for (const tc of delta.tool_calls) {
                    const idx = tc.index ?? 0;
                    if (!roundToolCalls[idx]) {
                      roundToolCalls[idx] = {
                        id: tc.id || `call_${round}_${idx}`,
                        type: 'function',
                        function: { name: '', arguments: '' }
                      };
                    }
                    if (tc.id) roundToolCalls[idx].id = tc.id;
                    if (tc.function?.name) roundToolCalls[idx].function.name += tc.function.name;
                    if (tc.function?.arguments) roundToolCalls[idx].function.arguments += tc.function.arguments;
                  }
                }
                refreshLiveNode(false);
              }
            } catch {
              // partial JSON line
            }
          }
        }

        isCurrentlyThinking = false;
        pauseThinkTimer();
        activeStreamTools = [];
        const validCalls = roundToolCalls.filter((tc) => tc && tc.function && tc.function.name);
        if (validCalls.length === 0) break;

        // Guard against stuck models repeating the exact same tool call in an endless loop
        const dupHit = validCalls.every((tc) => {
          const sig = `${tc.function.name}::${(tc.function.arguments || '').trim()}`;
          const cnt = (seenCallCounts.get(sig) || 0) + 1;
          seenCallCounts.set(sig, cnt);
          return cnt > 2;
        });
        if (dupHit) {
          showToast('Остановлен повтор одинакового вызова инструмента', 2500);
          break;
        }

        // Execute requested tools and feed results back to model!
        apiMessages.push({
          role: 'assistant',
          content: roundContent || null,
          tool_calls: validCalls
        });

        window.EyeEngine.setMode('thinking');
        const roundVisionCandidates = [];
        for (const call of validCalls) {
          let parsedArgs = {};
          try { parsedArgs = JSON.parse(call.function.arguments || '{}'); } catch {}
          const uiEntry = {
            id: call.id,
            name: call.function.name,
            argsRaw: call.function.arguments || '{}',
            argsPretty: JSON.stringify(parsedArgs, null, 2),
            status: 'running',
            durationMs: 0,
            resultText: '',
            visionSeen: false
          };
          assistantMsg.toolCalls.push(uiEntry);
          refreshLiveNode(true);

          const execResp = await fetch('/api/tools/exec', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: call.function.name, arguments: parsedArgs }),
            signal: state.abortController.signal
          });
          const execData = await execResp.json();
          const resultStr = typeof execData.result === 'string'
            ? execData.result
            : JSON.stringify(execData.result ?? execData, null, 2);
          uiEntry.status = 'done';
          uiEntry.durationMs = execData.durationMs || 0;
          uiEntry.resultText = resultStr;
          refreshLiveNode(true);

          apiMessages.push({
            role: 'tool',
            tool_call_id: call.id,
            name: call.function.name,
            content: resultStr.slice(0, 10000)
          });

          if (visionActive) {
            const imgPaths = extractGeneratedImageSources(call.function.name, resultStr);
            for (const p of imgPaths) {
              roundVisionCandidates.push({ path: p, uiEntry });
            }
          }
        }

        // If the active model supports Vision, feed generated/rendered tool images directly into its eyes!
        if (visionActive && roundVisionCandidates.length > 0) {
          const visionItems = [];
          for (const item of roundVisionCandidates.slice(0, 2)) {
            const dataUrl = await imageSrcToVisionDataUrl(item.path, 768);
            if (dataUrl) {
              visionItems.push({ url: dataUrl, path: item.path });
              item.uiEntry.visionSeen = true;
            }
          }
          if (visionItems.length > 0) {
            assistantMsg.visionGeneratedImages = visionItems;
            refreshLiveNode(true);
            const pathList = visionItems.map((x) => x.path).filter(Boolean).join(', ');
            apiMessages.push({
              role: 'user',
              content: [
                {
                  type: 'text',
                  text:
                    `[Система (Vision): вот результат инструмента (${pathList}). Строго сравни его с запросом пользователя: сохранился ли нужный персонаж/фон/одежда, появилась ли запрошенная деталь, нет ли явных артефактов? ` +
                    `Если пропал важный элемент запроса (например, фон или сам предмет/аксессуар) или при просьбе отредактировать ту же картинку персонаж стал совсем другим — исправь это (максимум 1 повтор через edit_image/generate_image) либо честно скажи пользователю, что именно не совпало.]`
                },
                ...visionItems.map((x) => ({ type: 'image_url', image_url: { url: x.url } }))
              ]
            });
          }
        }
      }
    } catch (err) {
      if (err.name !== 'AbortError') {
        assistantMsg.content = (assistantMsg.content ? assistantMsg.content + '\n\n' : '') + `**Ошибка:** ${err.message}`;
        showToast(err.message, 4000);
      }
    } finally {
      assistantMsg.streaming = false;
      assistantMsg.isThinkingOpen = false;
      refreshLiveNode(true);

      // Re-render final node cleanly so code copy buttons work
      const finalNode = createMessageNode(assistantMsg, msgIdx);
      msgNode.replaceWith(finalNode);

      state.generating = false;
      state.abortController = null;
      $('btn-send').classList.remove('hidden');
      $('btn-stop').classList.add('hidden');
      window.EyeEngine.setMode('idle');
      if (typeof markGenerationFinished === 'function') markGenerationFinished();

      persistChats();
      renderChatList();
      updateContextMeter();
    }
  }

  // === Attachments ===
  function renderAttachments() {
    const strip = $('attachment-strip');
    if (state.pendingImages.length === 0) {
      strip.classList.add('hidden');
      strip.innerHTML = '';
      return;
    }
    strip.classList.remove('hidden');
    strip.innerHTML = '';
    state.pendingImages.forEach((src, i) => {
      const div = document.createElement('div');
      div.className = 'att-thumb';
      div.innerHTML = `<img src="${src}" title="Нажми для увеличения" /><button class="att-remove" title="Удалить">✕</button>`;
      div.querySelector('img').addEventListener('click', () => {
        openLightbox(src, src, 'Прикреплённое изображение');
      });
      div.querySelector('.att-remove').addEventListener('click', (e) => {
        e.stopPropagation();
        state.pendingImages.splice(i, 1);
        renderAttachments();
      });
      strip.appendChild(div);
    });
  }

  function autoResizeTextarea() {
    const el = $('prompt-input');
    el.style.height = 'auto';
    el.style.height = Math.min(180, el.scrollHeight) + 'px';
  }

  // === Sync Parameters & Eye UI ===
  function syncParamsUI() {
    $('system-prompt').value = state.params.system_prompt || '';
    $('ctx-limit-input').value = state.params.context_length || 16384;
    $('ctx-limit-badge').textContent = formatNum(state.params.context_length || 16384);
    $('gpu-offload-input').value = state.params.gpu_offload || 'auto';
    if ($('kv-cache-select')) $('kv-cache-select').value = state.params.kv_cache || 'q8_0';
    if ($('flash-attn-toggle')) $('flash-attn-toggle').checked = state.params.flash_attn !== false;
    $('param-temp').value = state.params.temperature;
    $('val-temp').textContent = Number(state.params.temperature).toFixed(2);
    $('param-topp').value = state.params.top_p;
    $('val-topp').textContent = Number(state.params.top_p).toFixed(2);
    $('param-topk').value = state.params.top_k;
    $('val-topk').textContent = state.params.top_k;
    $('param-rep').value = state.params.repeat_penalty;
    $('val-rep').textContent = Number(state.params.repeat_penalty).toFixed(2);
    $('param-maxtokens').value = state.params.max_tokens || 0;
    $('val-maxtokens').textContent = state.params.max_tokens > 0 ? formatNum(state.params.max_tokens) : 'Авто';

    document.querySelectorAll('.mini-pill').forEach((b) => {
      b.classList.toggle('active', Number(b.dataset.ctx) === Number(state.params.context_length));
    });
  }

  function syncEyeUI() {
    const s = window.EyeEngine.getSettings();
    $('eye-opacity').value = Math.round(s.opacity * 100);
    $('eye-opacity-val').textContent = `${Math.round(s.opacity * 100)}%`;
    $('eye-scale').value = Math.round(s.scale * 100);
    $('eye-scale-val').textContent = `${Math.round(s.scale * 100)}%`;
    $('eye-density').value = s.density;
    $('eye-density-val').textContent = s.density === 1 ? 'Крупная' : s.density === 3 ? 'Мелкая' : 'Средняя';
    $('eye-track').checked = s.trackMouse;
    $('eye-custom-color').value = s.color;
    document.querySelectorAll('.swatch[data-color]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.color.toLowerCase() === s.color.toLowerCase());
    });
  }

  // === Event Listeners ===
  $('btn-toggle-sidebar').addEventListener('click', () => {
    $('sidebar').classList.toggle('collapsed');
  });

  $('btn-toggle-settings').addEventListener('click', () => {
    $('settings-drawer').classList.toggle('collapsed');
    $('btn-toggle-settings').classList.toggle('active', !$('settings-drawer').classList.contains('collapsed'));
  });

  $('btn-close-settings').addEventListener('click', () => {
    $('settings-drawer').classList.add('collapsed');
    $('btn-toggle-settings').classList.remove('active');
  });

  $('btn-eye-popover').addEventListener('click', (e) => {
    e.stopPropagation();
    $('eye-popover').classList.toggle('hidden');
    $('btn-eye-popover').classList.toggle('active', !$('eye-popover').classList.contains('hidden'));
  });

  document.addEventListener('click', (e) => {
    const pop = $('eye-popover');
    if (!pop.classList.contains('hidden') && !pop.contains(e.target) && !e.target.closest('#btn-eye-popover')) {
      pop.classList.add('hidden');
      $('btn-eye-popover').classList.remove('active');
    }
  });

  // Eye controls
  document.querySelectorAll('.swatch[data-color]').forEach((btn) => {
    btn.addEventListener('click', () => {
      window.EyeEngine.updateSettings({ color: btn.dataset.color });
      syncEyeUI();
    });
  });

  $('eye-custom-color').addEventListener('input', (e) => {
    window.EyeEngine.updateSettings({ color: e.target.value });
    syncEyeUI();
  });

  $('eye-opacity').addEventListener('input', (e) => {
    window.EyeEngine.updateSettings({ opacity: Number(e.target.value) / 100 });
    syncEyeUI();
  });

  $('eye-scale').addEventListener('input', (e) => {
    window.EyeEngine.updateSettings({ scale: Number(e.target.value) / 100 });
    syncEyeUI();
  });

  $('eye-density').addEventListener('input', (e) => {
    window.EyeEngine.updateSettings({ density: Number(e.target.value) });
    syncEyeUI();
  });

  $('eye-track').addEventListener('change', (e) => {
    window.EyeEngine.updateSettings({ trackMouse: e.target.checked });
  });

  $('btn-blink-now').addEventListener('click', () => window.EyeEngine.blinkNow());

  // === AFK Peering Mode ===
  const afkState = {
    active: false,
    timeoutSec: Number(localStorage.getItem('eye_studio_afk_sec') ?? 20),
    timer: null,
    enteredAt: 0,
    lastWakeX: 0,
    lastWakeY: 0,
    hasUnreadDone: false
  };

  function getCurrentAfkStatus() {
    if (state.generating) return 'generating';
    if (afkState.hasUnreadDone) return 'done';
    return 'idle';
  }

  function updateAfkStatus(explicitStatus = null) {
    if (explicitStatus === 'generating') {
      afkState.hasUnreadDone = false;
    }
    window.EyeEngine.setAfkStatus(explicitStatus || getCurrentAfkStatus());
  }

  function markGenerationFinished() {
    afkState.hasUnreadDone = true;
    window.EyeEngine.setAfkStatus('done');
  }

  function syncAfkUI() {
    const sel = $('afk-timeout');
    if (sel) sel.value = String(afkState.timeoutSec);
    const lbl = $('afk-timeout-val');
    if (lbl) lbl.textContent = afkState.timeoutSec > 0 ? `${afkState.timeoutSec} сек` : 'Выкл';
  }

  function enterAfk(manual = false) {
    if (afkState.active) return;
    afkState.active = true;
    afkState.enteredAt = performance.now();
    $('eye-popover').classList.add('hidden');
    $('btn-eye-popover').classList.remove('active');
    document.body.classList.add('afk-mode');
    window.EyeEngine.setAfk(true, getCurrentAfkStatus());
  }

  function exitAfk() {
    if (!afkState.active) {
      if (!state.generating && afkState.hasUnreadDone) {
        afkState.hasUnreadDone = false;
        window.EyeEngine.setAfkStatus('idle');
      }
      scheduleAfk();
      return;
    }
    afkState.active = false;
    if (!state.generating) {
      afkState.hasUnreadDone = false;
      window.EyeEngine.setAfkStatus('idle');
    }
    document.body.classList.remove('afk-mode');
    window.EyeEngine.setAfk(false);
    scheduleAfk();
  }

  function scheduleAfk() {
    clearTimeout(afkState.timer);
    if (afkState.timeoutSec <= 0) return;
    afkState.timer = setTimeout(() => enterAfk(false), afkState.timeoutSec * 1000);
  }

  $('afk-timeout').addEventListener('change', (e) => {
    afkState.timeoutSec = Number(e.target.value) || 0;
    localStorage.setItem('eye_studio_afk_sec', String(afkState.timeoutSec));
    syncAfkUI();
    scheduleAfk();
  });

  $('btn-afk-now').addEventListener('click', (e) => {
    e.stopPropagation();
    clearTimeout(afkState.timer);
    enterAfk(true);
  });

  window.addEventListener('mousemove', (e) => {
    if (afkState.active) {
      // 650ms grace after clicking "AFK сейчас" / F9 + 14px deadzone against desk vibration
      if (performance.now() - afkState.enteredAt < 650) {
        afkState.lastWakeX = e.clientX;
        afkState.lastWakeY = e.clientY;
        return;
      }
      if (Math.hypot(e.clientX - afkState.lastWakeX, e.clientY - afkState.lastWakeY) > 14) {
        exitAfk();
      }
    } else {
      afkState.lastWakeX = e.clientX;
      afkState.lastWakeY = e.clientY;
      scheduleAfk();
    }
  });

  window.addEventListener('mousedown', (e) => {
    if (afkState.active && performance.now() - afkState.enteredAt > 350) {
      exitAfk();
    } else if (!afkState.active) {
      if (!e.target.closest('#btn-afk-now') && !e.target.closest('#btn-eye-popover') && !state.generating && afkState.hasUnreadDone) {
        afkState.hasUnreadDone = false;
        window.EyeEngine.setAfkStatus('idle');
      }
      scheduleAfk();
    }
  });

  window.addEventListener('wheel', () => {
    if (afkState.active) exitAfk();
    else {
      if (!state.generating && afkState.hasUnreadDone) {
        afkState.hasUnreadDone = false;
        window.EyeEngine.setAfkStatus('idle');
      }
      scheduleAfk();
    }
  }, { passive: true });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'F9') {
      e.preventDefault();
      if (afkState.active) exitAfk();
      else {
        clearTimeout(afkState.timer);
        enterAfk(true);
      }
      return;
    }
    if (afkState.active) exitAfk();
    else {
      if (!state.generating && afkState.hasUnreadDone) {
        afkState.hasUnreadDone = false;
        window.EyeEngine.setAfkStatus('idle');
      }
      scheduleAfk();
    }
  });

  syncAfkUI();
  scheduleAfk();

  // Chat & model controls
  $('btn-new-chat').addEventListener('click', () => {
    if (!state.generating) createNewChat(true);
  });

  $('chat-search').addEventListener('input', renderChatList);

  $('model-select').addEventListener('change', (e) => {
    state.selectedModel = e.target.value;
    localStorage.setItem('eye_studio_model', state.selectedModel);
    const m = state.models.find((x) => x.id === state.selectedModel);
    if (state.params.auto_optimize !== false && m && m.recommended) {
      applyOptimalProfileForModel(m, true);
    } else if (m && m.loaded_context_length > 0) {
      state.params.context_length = m.loaded_context_length;
      syncParamsUI();
    }
    renderModelSelect();
    renderModelCaps();
    updateOptimalBadge();
    updateContextMeter();
  });

  $('auto-opt-toggle').addEventListener('change', (e) => {
    state.params.auto_optimize = e.target.checked;
    saveParams();
    if (state.params.auto_optimize) {
      const m = getSelectedModelObj();
      if (m && m.recommended) applyOptimalProfileForModel(m, true);
    } else {
      updateOptimalBadge();
      showToast('Авто-настройки выключены (ручной режим)');
    }
  });

  $('btn-refresh-models').addEventListener('click', () => {
    refreshStatus();
    showToast('Папки с GGUF-моделями пересканированы');
  });

  $('btn-quick-load').addEventListener('click', loadSelectedModel);
  $('btn-quick-unload').addEventListener('click', unloadCurrentModel);
  $('btn-load-model').addEventListener('click', loadSelectedModel);
  $('btn-unload-all').addEventListener('click', unloadCurrentModel);

  $('btn-cancel-load').addEventListener('click', async () => {
    await fetch('/api/models/cancel', { method: 'POST' });
    hideLoadBanner();
    showToast('Загрузка отменена');
    refreshStatus();
  });

  // Tools popover
  $('btn-tools-popover').addEventListener('click', (e) => {
    e.stopPropagation();
    $('eye-popover').classList.add('hidden');
    $('btn-eye-popover').classList.remove('active');
    $('tools-popover').classList.toggle('hidden');
  });

  $('tools-master-toggle').addEventListener('change', (e) => {
    toolsState.masterEnabled = e.target.checked;
    saveToolsPrefs();
    renderToolsUI();
  });

  $('tools-auto-toggle')?.addEventListener('change', (e) => {
    toolsState.autoMode = e.target.checked;
    toolsState.lastAutoServers = null;
    saveToolsPrefs();
    renderToolsUI();
    showToast(
      toolsState.autoMode
        ? '⚡ Авто-подбор инструментов включён — контекст экономится автоматически'
        : 'Ручной выбор инструментов включён',
      2600
    );
  });

  // Delegated 1-click Pip Install handler inside chat messages & code/artifact cards
  $('messages')?.addEventListener('click', async (e) => {
    const pipBtn = e.target.closest('[data-pip-pkgs]');
    if (!pipBtn || pipBtn.disabled) return;
    const pkgs = String(pipBtn.dataset.pipPkgs || '').trim().split(/\s+/).filter(Boolean);
    if (pkgs.length === 0) return;

    const oldTxt = pipBtn.textContent;
    pipBtn.disabled = true;
    pipBtn.textContent = '⏳ Установка...';

    const bar = pipBtn.closest('.pip-install-bar');
    const card = pipBtn.closest('.artifact-card, .code-block');
    const logEl = bar?.querySelector('.pip-install-log') || card?.querySelector('.artifact-console');
    if (logEl) {
      logEl.classList.remove('hidden');
      logEl.innerHTML = `<div class="con-meta">Выполняется: python -m pip install ${escapeHtml(pkgs.join(' '))}...</div>`;
    }

    try {
      const r = await fetch('/api/python/pip-install', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ packages: pkgs })
      });
      const d = await r.json();
      const dur = d.duration_ms ? ` · ${(d.duration_ms / 1000).toFixed(1)}с` : '';
      const outTxt = (d.stdout || '').trim();
      const errTxt = (d.stderr || d.error || '').trim();
      if (logEl) {
        logEl.innerHTML =
          `<div class="con-meta">pip install ${escapeHtml((d.packages || pkgs).join(' '))} · код ${d.exit_code ?? (d.ok ? 0 : 1)}${dur}</div>` +
          (outTxt ? `<div class="con-ok">${escapeHtml(outTxt.slice(-2500))}</div>` : '') +
          (errTxt ? `<div class="con-err">${escapeHtml(errTxt.slice(-2000))}</div>` : '');
      }
      if (d.ok) {
        pipBtn.classList.add('done');
        pipBtn.textContent = '✓ Установлено';
        showToast(`📦 Установлено: ${(d.packages || pkgs).join(', ')}`, 3200);
      } else {
        pipBtn.disabled = false;
        pipBtn.textContent = '↻ Повторить pip';
        showToast(`Ошибка pip install (код ${d.exit_code})`, 3800);
      }
    } catch (err) {
      if (logEl) logEl.innerHTML = `<div class="con-err">${escapeHtml(err.message)}</div>`;
      pipBtn.disabled = false;
      pipBtn.textContent = oldTxt;
      showToast('Ошибка pip: ' + err.message, 3500);
    }
  });

  // Delegated interactive handlers for raw fenced ```html / ```python / ```js code blocks right in chat!
  $('messages')?.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-cb-act]');
    if (!btn) return;
    const act = btn.dataset.cbAct;
    const block = btn.closest('.code-block');
    if (!block) return;
    const code = block.querySelector('pre code')?.textContent || '';
    if (!code.trim()) return;

    if (act === 'html-preview' || act === 'html-window') {
      const wrap = block.querySelector('.artifact-preview-wrap');
      if (act === 'html-preview' && wrap && !wrap.classList.contains('hidden')) {
        wrap.classList.add('hidden');
        wrap.innerHTML = '';
        btn.textContent = '▶ Запустить в чате';
        return;
      }
      const fname = block.dataset.savedFile || `preview_${Date.now()}.html`;
      try {
        const sr = await fetch('/api/workspace/save', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ filename: fname, content: code })
        });
        const sd = await sr.json();
        if (!sd.ok) { showToast('Ошибка сохранения: ' + (sd.error || ''), 3000); return; }
        block.dataset.savedFile = sd.filename;
        if (act === 'html-window') {
          window.open(sd.preview_url + '?t=' + Date.now(), '_blank', 'noopener');
        } else if (wrap) {
          wrap.classList.remove('hidden');
          wrap.innerHTML = `<iframe class="artifact-iframe" src="${escapeHtml(sd.preview_url)}?t=${Date.now()}" sandbox="allow-scripts allow-forms allow-modals allow-pointer-lock allow-same-origin"></iframe>`;
          btn.textContent = '▾ Скрыть';
        }
      } catch (err) {
        showToast('Ошибка: ' + err.message, 3000);
      }
      return;
    }

    if (act === 'py-run' || act === 'py-cmd' || act === 'bat-run' || act === 'bat-cmd' || act === 'js-run') {
      const ext = act === 'js-run' ? 'js' : (act === 'bat-run' || act === 'bat-cmd') ? 'bat' : 'py';
      const fname = block.dataset.savedFile || `snippet_${Date.now()}.${ext}`;
      const con = block.querySelector('.artifact-console');
      const oldTxt = btn.textContent;
      btn.disabled = true;
      btn.textContent = (act === 'py-cmd' || act === 'bat-cmd') ? 'Открываю...' : '⏳ Запуск...';
      if (con) {
        con.classList.remove('hidden');
        con.innerHTML = '<div class="con-meta">Выполнение...</div>';
      }
      try {
        const sr = await fetch('/api/workspace/save', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ filename: fname, content: code })
        });
        const sd = await sr.json();
        if (!sd.ok) throw new Error(sd.error || 'Не удалось сохранить файл');
        block.dataset.savedFile = sd.filename;
        const rr = await fetch('/api/workspace/run', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ filename: sd.filename, openInCmd: act === 'py-cmd' || act === 'bat-cmd' })
        });
        const d = await rr.json();
        const dur = d.duration_ms ? ` · ${(d.duration_ms / 1000).toFixed(2)}с` : '';
        const outTxt = [d.note || '', d.stdout || ''].filter(Boolean).join('\n').trim();
        const errTxt = (d.stderr || d.error || '').trim();
        if (con) {
          con.innerHTML =
            `<div class="con-meta">Консоль (${escapeHtml(sd.filename)}) · код ${d.exit_code ?? (d.ok ? 0 : 1)}${dur}</div>` +
            (outTxt ? `<div class="con-ok">${escapeHtml(outTxt)}</div>` : '') +
            (errTxt ? `<div class="con-err">${escapeHtml(errTxt)}</div>` : '') +
            (!outTxt && !errTxt ? '<div class="con-meta">(вывод пуст)</div>' : '');
        }
        let fixBtn = block.querySelector('[data-cb-act="cb-fix"]');
        if (!d.ok && !fixBtn) {
          fixBtn = document.createElement('button');
          fixBtn.className = 'art-btn fix code-inline-btn';
          fixBtn.dataset.cbAct = 'cb-fix';
          fixBtn.textContent = '🔧 Исправить ИИ';
          block.querySelector('.code-header .artifact-actions')?.prepend(fixBtn);
        } else if (d.ok && fixBtn) {
          fixBtn.remove();
        }
        const missingMods = extractMissingPyModules(errTxt);
        if (!d.ok && missingMods.length > 0 && !block.querySelector('[data-pip-pkgs]')) {
          const pipBtn = document.createElement('button');
          pipBtn.className = 'art-btn pip code-inline-btn';
          pipBtn.dataset.pipPkgs = missingMods.join(' ');
          pipBtn.textContent = `📦 Установить ${missingMods.join(', ')}`;
          block.querySelector('.code-header .artifact-actions')?.prepend(pipBtn);
        }
        block.dataset.lastErr = errTxt;
      } catch (err) {
        if (con) con.innerHTML = `<div class="con-err">${escapeHtml(err.message)}</div>`;
      } finally {
        btn.disabled = false;
        btn.textContent = oldTxt;
      }
      return;
    }

    if (act === 'cb-fix') {
      const fname = block.dataset.savedFile || 'script.py';
      const errTxt = block.dataset.lastErr || block.querySelector('.con-err')?.textContent || 'неизвестная ошибка';
      const input = $('prompt-input');
      if (input) {
        input.value = `В коде (${fname}) при запуске возникла ошибка:\n\`\`\`\n${errTxt.trim().slice(0, 2000)}\n\`\`\`\nИсправь ошибку и проверь через create_and_run_file.`;
        autoResizeTextarea();
        sendMessage();
      }
    }
  });

  // Delegated interactive handlers for in-chat Workspace File Cards (.py / .html / .js)
  $('messages')?.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-art-act]');
    if (!btn) return;
    const act = btn.dataset.artAct;
    const file = btn.dataset.file;
    const card = btn.closest('.artifact-card');
    if (!card || !file) return;

    if (act === 'preview') {
      const wrap = card.querySelector('.artifact-preview-wrap');
      if (!wrap) return;
      const opening = wrap.classList.contains('hidden');
      wrap.classList.toggle('hidden', !opening);
      if (opening) {
        const url = btn.dataset.url || `/api/workspace/file/${encodeURIComponent(file)}`;
        wrap.innerHTML = `<iframe class="artifact-iframe" src="${escapeHtml(url)}?t=${Date.now()}" sandbox="allow-scripts allow-forms allow-modals allow-pointer-lock allow-same-origin"></iframe>`;
        btn.textContent = '▾ Скрыть';
      } else {
        wrap.innerHTML = '';
        btn.textContent = '▶ Предпросмотр';
      }
      return;
    }

    if (act === 'code') {
      const pre = card.querySelector('.artifact-code-wrap');
      if (!pre) return;
      const opening = pre.classList.contains('hidden');
      if (opening && !pre.dataset.loaded) {
        pre.textContent = 'Загрузка кода...';
        try {
          const r = await fetch(`/api/workspace/read?file=${encodeURIComponent(file)}`);
          const d = await r.json();
          pre.textContent = d.ok ? d.content : ('Ошибка: ' + (d.error || ''));
          pre.dataset.loaded = '1';
        } catch (err) {
          pre.textContent = 'Ошибка: ' + err.message;
        }
      }
      pre.classList.toggle('hidden', !opening);
      return;
    }

    if (act === 'reveal') {
      try {
        const r = await fetch('/api/workspace/reveal', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ filename: file })
        });
        const d = await r.json();
        if (!d.ok) showToast('Ошибка: ' + (d.error || ''), 3000);
      } catch {}
      return;
    }

    if (act === 'copy') {
      try {
        const r = await fetch(`/api/workspace/read?file=${encodeURIComponent(file)}`);
        const d = await r.json();
        if (d.ok) {
          await navigator.clipboard.writeText(d.content);
          showToast(`Код ${file} скопирован`);
        }
      } catch {}
      return;
    }

    if (act === 'run' || act === 'cmd') {
      const con = card.querySelector('.artifact-console');
      const oldTxt = btn.textContent;
      btn.disabled = true;
      btn.textContent = act === 'cmd' ? 'Открываю...' : '⏳ Запуск...';
      if (con) {
        con.classList.remove('hidden');
        con.innerHTML = '<div class="con-meta">Выполнение...</div>';
      }
      try {
        const r = await fetch('/api/workspace/run', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ filename: file, openInCmd: act === 'cmd' })
        });
        const d = await r.json();
        const dur = d.duration_ms ? ` · ${(d.duration_ms / 1000).toFixed(2)}с` : '';
        const outTxt = [d.note || '', d.stdout || ''].filter(Boolean).join('\n').trim();
        const errTxt = (d.stderr || d.error || '').trim();
        if (con) {
          con.innerHTML =
            `<div class="con-meta">Консоль · код ${d.exit_code ?? (d.ok ? 0 : 1)}${dur}</div>` +
            (outTxt ? `<div class="con-ok">${escapeHtml(outTxt)}</div>` : '') +
            (errTxt ? `<div class="con-err">${escapeHtml(errTxt)}</div>` : '') +
            (!outTxt && !errTxt ? '<div class="con-meta">(вывод пуст)</div>' : '');
        }
        card.classList.toggle('is-ok', !!d.ok);
        card.classList.toggle('is-error', !d.ok);
        card.dataset.lastErr = errTxt;
        const badge = card.querySelector('.artifact-badge');
        if (badge) {
          badge.className = 'artifact-badge ' + (d.ok ? 'ok' : 'err');
          badge.textContent = d.ok ? '✓ Код 0 · Работает' : `✕ Ошибка (${d.exit_code ?? 1})`;
        }
        // Show "Fix with AI" button automatically if manual run failed!
        let fixBtn = card.querySelector('[data-art-act="fix"]');
        if (!d.ok && !fixBtn) {
          fixBtn = document.createElement('button');
          fixBtn.className = 'art-btn fix';
          fixBtn.dataset.artAct = 'fix';
          fixBtn.dataset.file = file;
          fixBtn.textContent = '🔧 Исправить ИИ';
          card.querySelector('.artifact-actions')?.appendChild(fixBtn);
        } else if (d.ok && fixBtn) {
          fixBtn.remove();
        }
        const missingMods = extractMissingPyModules(errTxt);
        if (!d.ok && missingMods.length > 0 && !card.querySelector('[data-pip-pkgs]')) {
          const pipBtn = document.createElement('button');
          pipBtn.className = 'art-btn pip';
          pipBtn.dataset.pipPkgs = missingMods.join(' ');
          pipBtn.textContent = `📦 Установить ${missingMods.join(', ')}`;
          card.querySelector('.artifact-actions')?.appendChild(pipBtn);
        }
      } catch (err) {
        if (con) con.innerHTML = `<div class="con-err">${escapeHtml(err.message)}</div>`;
      } finally {
        btn.disabled = false;
        btn.textContent = oldTxt;
      }
      return;
    }

    if (act === 'fix') {
      const con = card.querySelector('.artifact-console');
      const errText = card.dataset.lastErr || con?.querySelector('.con-err')?.textContent || con?.textContent || 'неизвестная ошибка';
      const input = $('prompt-input');
      if (input) {
        input.value = `В файле ${file} при запуске возникла ошибка:\n\`\`\`\n${errText.trim().slice(0, 2000)}\n\`\`\`\nИсправь код, пересохрани и проверь через create_and_run_file, пока не заработает без ошибок.`;
        autoResizeTextarea();
        sendMessage();
      }
    }
  });

  $('btn-reload-mcp').addEventListener('click', async () => {
    const btn = $('btn-reload-mcp');
    btn.disabled = true;
    btn.textContent = 'Подключение...';
    try {
      const r = await fetch('/api/tools/reload', { method: 'POST' });
      const d = await r.json();
      toolsState.servers = Array.isArray(d.servers) ? d.servers : [];
      renderToolsUI();
      showToast(`MCP обновлены: ${d.totalTools || 0} инстр.`);
    } finally {
      btn.disabled = false;
      btn.textContent = '↻ Переподключить MCP';
    }
  });

  document.addEventListener('click', (e) => {
    const tpop = $('tools-popover');
    if (tpop && !tpop.classList.contains('hidden') && !tpop.contains(e.target) && !e.target.closest('#btn-tools-popover')) {
      tpop.classList.add('hidden');
    }
  });

  // Preset select
  $('preset-select').addEventListener('change', (e) => {
    const p = state.presets.find((x) => x.id === e.target.value);
    if (!p) return;
    if (p.temperature !== undefined) state.params.temperature = p.temperature;
    if (p.top_p !== undefined) state.params.top_p = p.top_p;
    if (p.top_k !== undefined) state.params.top_k = p.top_k;
    if (p.repeat_penalty !== undefined) state.params.repeat_penalty = p.repeat_penalty;
    if (p.system_prompt !== undefined) state.params.system_prompt = p.system_prompt;
    if (p.context_length) state.params.context_length = p.context_length;
    if (p.gpu_layers !== undefined) state.params.gpu_offload = String(p.gpu_layers);
    if (p.kv_cache) state.params.kv_cache = p.kv_cache;
    saveParams();
    syncParamsUI();
    updateContextMeter();
    showToast(`Пресет «${p.name}» применён`);
  });

  // Engine & Sampling params
  $('kv-cache-select').addEventListener('change', (e) => {
    state.params.kv_cache = e.target.value;
    saveParams();
  });

  $('flash-attn-toggle').addEventListener('change', (e) => {
    state.params.flash_attn = e.target.checked;
    saveParams();
  });

  // Sampling params
  $('system-prompt').addEventListener('input', (e) => {
    state.params.system_prompt = e.target.value;
    saveParams();
    updateContextMeter();
  });

  document.querySelectorAll('.mini-pill').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.params.context_length = Number(btn.dataset.ctx);
      saveParams();
      syncParamsUI();
      updateContextMeter();
    });
  });

  $('ctx-limit-input').addEventListener('change', (e) => {
    state.params.context_length = Math.max(512, Number(e.target.value) || 32768);
    saveParams();
    syncParamsUI();
    updateContextMeter();
  });

  $('gpu-offload-input').addEventListener('input', (e) => {
    state.params.gpu_offload = e.target.value.trim();
    saveParams();
  });

  $('param-temp').addEventListener('input', (e) => {
    state.params.temperature = Number(e.target.value);
    saveParams();
    syncParamsUI();
  });

  $('param-topp').addEventListener('input', (e) => {
    state.params.top_p = Number(e.target.value);
    saveParams();
    syncParamsUI();
  });

  $('param-topk').addEventListener('input', (e) => {
    state.params.top_k = Number(e.target.value);
    saveParams();
    syncParamsUI();
  });

  $('param-rep').addEventListener('input', (e) => {
    state.params.repeat_penalty = Number(e.target.value);
    saveParams();
    syncParamsUI();
  });

  $('param-maxtokens').addEventListener('input', (e) => {
    state.params.max_tokens = Math.max(0, Number(e.target.value) || 0);
    saveParams();
    syncParamsUI();
  });

  $('btn-add-dir').addEventListener('click', async () => {
    const inp = $('new-model-dir');
    const dir = inp.value.trim();
    if (!dir) return;
    const r = await fetch('/api/model-dirs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ add: dir })
    });
    const d = await r.json();
    if (d.ok) {
      inp.value = '';
      showToast('Папка добавлена');
      refreshStatus();
    } else {
      showToast('Ошибка: ' + (d.error || 'неверный путь'), 3500);
    }
  });

  $('btn-export-md').addEventListener('click', () => {
    const chat = getActiveChat();
    if (!chat || chat.messages.length === 0) {
      showToast('Чат пустой');
      return;
    }
    const md = chat.messages
      .map((m) => `### ${m.role === 'user' ? 'User' : (m.model || 'Assistant')}\n\n${m.content}\n`)
      .join('\n---\n\n');
    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${chat.title.replace(/[^\wа-яА-Я0-9 -]/g, '').slice(0, 32) || 'chat'}.md`;
    a.click();
  });

  // Composer events
  $('prompt-input').addEventListener('input', () => {
    autoResizeTextarea();
    const tok = estimateTokens($('prompt-input').value);
    $('draft-tokens').textContent = `~${formatNum(tok)} tok`;
    updateContextMeter();
  });

  $('prompt-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendMessage();
    }
  });

  $('btn-send').addEventListener('click', sendMessage);

  $('btn-stop').addEventListener('click', () => {
    if (state.abortController) state.abortController.abort();
  });

  $('image-input').addEventListener('change', async (e) => {
    const files = Array.from(e.target.files || []);
    await attachImageFiles(files);
    e.target.value = '';
  });

  // Ctrl+V clipboard image paste (works in prompt input and anywhere in Chat tab)
  function extractClipboardImageFiles(clipboardData) {
    if (!clipboardData) return [];
    const files = [];
    if (clipboardData.items) {
      for (const item of Array.from(clipboardData.items)) {
        if (item.kind === 'file' && item.type && item.type.startsWith('image/')) {
          const f = item.getAsFile();
          if (f) files.push(f);
        }
      }
    }
    if (files.length === 0 && clipboardData.files && clipboardData.files.length > 0) {
      for (const f of Array.from(clipboardData.files)) {
        if (f && f.type && f.type.startsWith('image/')) files.push(f);
      }
    }
    return files;
  }

  $('prompt-input').addEventListener('paste', async (e) => {
    const imgFiles = extractClipboardImageFiles(e.clipboardData);
    if (imgFiles.length > 0) {
      e.preventDefault();
      await attachImageFiles(imgFiles, 'Ctrl+V');
    }
  });

  document.addEventListener('paste', async (e) => {
    if (activeTab !== 'chat') return;
    const target = e.target;
    if (target === $('prompt-input')) return; // already handled above
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return;
    const imgFiles = extractClipboardImageFiles(e.clipboardData);
    if (imgFiles.length > 0) {
      e.preventDefault();
      await attachImageFiles(imgFiles, 'Ctrl+V');
      $('prompt-input')?.focus();
    }
  });

  // Drag & Drop image files onto composer / chat stage
  const composerEl = document.querySelector('.composer');
  const chatStageEl = $('chat-stage');
  if (chatStageEl && composerEl) {
    let dragDepth = 0;
    const hasFiles = (e) => e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');
    chatStageEl.addEventListener('dragenter', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepth++;
      composerEl.classList.add('drag-over');
    });
    chatStageEl.addEventListener('dragover', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
    });
    chatStageEl.addEventListener('dragleave', (e) => {
      if (!hasFiles(e)) return;
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) composerEl.classList.remove('drag-over');
    });
    chatStageEl.addEventListener('drop', async (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepth = 0;
      composerEl.classList.remove('drag-over');
      const dropped = Array.from(e.dataTransfer.files || []);
      if (dropped.length > 0) {
        await attachImageFiles(dropped, 'перетащено');
        $('prompt-input')?.focus();
      }
    });
  }

  // Start right drawer collapsed on smaller screens, open on wide monitors
  if (window.innerWidth < 1260) {
    $('settings-drawer').classList.add('collapsed');
  } else {
    $('btn-toggle-settings').classList.add('active');
  }

  // === Rounded Window Corners when NOT maximized / NOT fullscreen ===
  function updateWindowedCorners() {
    const isFullscreen = !!document.fullscreenElement;
    const isMaximized =
      window.outerWidth >= window.screen.availWidth - 10 &&
      window.outerHeight >= window.screen.availHeight - 10;
    document.body.classList.toggle('windowed-mode', !isFullscreen && !isMaximized);
  }
  window.addEventListener('resize', updateWindowedCorners);
  document.addEventListener('fullscreenchange', updateWindowedCorners);
  updateWindowedCorners();

  // === Navigation Tabs (Чат / Магазин / Сервер) ===
  let activeTab = 'chat';
  let storeLoadedOnce = false;
  function switchTab(tab) {
    activeTab = tab;
    $('tab-chat')?.classList.toggle('active', tab === 'chat');
    $('tab-store')?.classList.toggle('active', tab === 'store');
    $('tab-server')?.classList.toggle('active', tab === 'server');
    $('chat-stage')?.classList.toggle('hidden', tab !== 'chat');
    $('store-stage')?.classList.toggle('hidden', tab !== 'store');
    $('server-stage')?.classList.toggle('hidden', tab !== 'server');
    if (tab === 'server') refreshApiLogs();
    if (tab === 'store') {
      updateStoreGpuHeader();
      renderStoreDownloads();
      if (!storeLoadedOnce) {
        storeLoadedOnce = true;
        fetchStoreModels();
      }
    }
  }
  $('tab-chat').addEventListener('click', () => switchTab('chat'));
  $('tab-store')?.addEventListener('click', () => switchTab('store'));
  $('tab-server').addEventListener('click', () => switchTab('server'));

  // === Model Store / Marketplace (Hugging Face GGUF) ===
  const storeState = {
    category: 'featured',
    sort: 'downloads',
    query: '',
    loading: false,
    items: [],
    activeModalRepo: '',
    modalData: null,
    notifiedDoneIds: new Set()
  };

  function formatCompactCount(n) {
    const num = Number(n || 0);
    if (num >= 1e6) return (num / 1e6).toFixed(1) + 'M';
    if (num >= 1e3) return (num / 1e3).toFixed(1) + 'K';
    return String(num);
  }

  function formatEta(sec) {
    const s = Math.max(0, Math.round(Number(sec || 0)));
    if (!s) return '';
    if (s < 60) return `${s}с`;
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${m}м ${r}с`;
  }

  function updateStoreGpuHeader() {
    const pill = $('store-gpu-pill');
    if (!pill) return;
    if (state.gpu && state.gpu.vramTotalMB) {
      const gb = (state.gpu.vramTotalMB / 1024).toFixed(1);
      pill.textContent = `${state.gpu.name || 'GPU'} · ${gb} ГБ VRAM`;
    } else {
      pill.textContent = 'GPU: локальный режим';
    }
  }

  function renderInstalledStoreGrid() {
    const grid = $('store-grid');
    if (!grid) return;
    const models = state.models || [];
    if (models.length === 0) {
      grid.innerHTML = '<div class="store-empty glass">Пока нет скачанных GGUF-моделей. Переключись на «🔥 Популярные» и скачай любую модель в 1 клик!</div>';
      return;
    }
    grid.innerHTML = models
      .map((m) => {
        const c = m.capabilities || {};
        const badges = [
          m.state === 'loaded' ? '<span class="store-badge installed">● Загружена в GPU</span>' : '<span class="store-badge">GGUF</span>',
          m.quantization ? `<span class="store-badge">${escapeHtml(m.quantization)}</span>` : '',
          c.tools ? `<span class="store-badge">${uiIco('wrench')}<span>Инструменты</span></span>` : '',
          c.vision ? `<span class="store-badge vision">${uiIco('eye')}<span>Vision</span></span>` : c.visionNeedsMmproj ? `<span class="store-badge">${uiIco('eye')}<span>нужен mmproj</span></span>` : '',
          c.thinking ? `<span class="store-badge">${uiIco('brain')}<span>Мышление</span></span>` : ''
        ].filter(Boolean).join('');
        return `
          <div class="store-card glass" data-local-model="${escapeHtml(m.id)}">
            <div>
              <div class="store-card-top">
                <div>
                  <div class="store-author">${escapeHtml(m.arch || 'local gguf')}</div>
                  <div class="store-name">${escapeHtml(m.id)}</div>
                </div>
                <span class="store-param-tag">${m.sizeGB} ГБ</span>
              </div>
              <div class="store-badges" style="margin-top:8px;">${badges}</div>
            </div>
            <div class="store-card-foot">
              <div class="store-stats"><span title="${escapeHtml(m.path)}">${escapeHtml(m.fileName)}</span></div>
              <div class="field-row gap">
                <button class="art-btn run" data-store-load="${escapeHtml(m.id)}">${uiIco('play')}<span>Загрузить</span></button>
                <button class="art-btn" data-store-del-local="${escapeHtml(m.path)}" title="Удалить GGUF с диска">${uiIco('trash')}</button>
              </div>
            </div>
          </div>
        `;
      })
      .join('');
  }

  async function fetchStoreModels() {
    const grid = $('store-grid');
    if (!grid) return;
    updateStoreGpuHeader();

    if (storeState.category === 'installed' && !storeState.query) {
      renderInstalledStoreGrid();
      return;
    }

    storeState.loading = true;
    grid.innerHTML = '<div class="store-empty glass">Поиск GGUF-моделей на Hugging Face...</div>';
    try {
      const params = new URLSearchParams({
        q: storeState.query,
        category: storeState.category === 'installed' ? 'featured' : storeState.category,
        sort: storeState.sort,
        limit: '24'
      });
      const r = await fetch(`/api/store/search?${params.toString()}`);
      const d = await r.json();
      if (!d.ok) throw new Error(d.error || 'Ошибка Hugging Face');
      storeState.items = d.items || [];
      if (d.modelsDir && $('store-dl-dir')) $('store-dl-dir').textContent = d.modelsDir;
      renderStoreGrid();
    } catch (err) {
      grid.innerHTML = `<div class="store-empty glass">Не удалось загрузить каталог Hugging Face: ${escapeHtml(err.message)}</div>`;
    } finally {
      storeState.loading = false;
    }
  }

  function renderStoreGrid() {
    const grid = $('store-grid');
    if (!grid) return;
    if (!storeState.items || storeState.items.length === 0) {
      grid.innerHTML = '<div class="store-empty glass">Ничего не найдено. Попробуй другой запрос (например: Qwen3, Gemma, Llama, DeepSeek, Mistral).</div>';
      return;
    }
    grid.innerHTML = storeState.items
      .map((item) => {
        const b = item.badges || {};
        const badges = [
          item.installed ? '<span class="store-badge installed">✓ Есть на ПК</span>' : '',
          b.vision ? `<span class="store-badge vision">${uiIco('eye')}<span>Vision</span></span>` : '',
          b.thinking ? `<span class="store-badge">${uiIco('brain')}<span>Мышление</span></span>` : '',
          b.coding ? `<span class="store-badge">${uiIco('code')}<span>Кодинг</span></span>` : '',
          b.tools ? `<span class="store-badge">${uiIco('wrench')}<span>Tools</span></span>` : ''
        ].filter(Boolean).join('');
        return `
          <div class="store-card glass" data-store-repo="${escapeHtml(item.id)}">
            <div>
              <div class="store-card-top">
                <div>
                  <div class="store-author">${escapeHtml(item.author)}</div>
                  <div class="store-name">${escapeHtml(item.name)}</div>
                </div>
                ${item.paramLabel ? `<span class="store-param-tag">${escapeHtml(item.paramLabel)}</span>` : ''}
              </div>
              <div class="store-badges" style="margin-top:8px;">${badges || '<span class="store-badge">GGUF</span>'}</div>
            </div>
            <div class="store-card-foot">
              <div class="store-stats">
                <span title="Скачиваний">↓ ${formatCompactCount(item.downloads)}</span>
                <span title="Лайков">♥ ${formatCompactCount(item.likes)}</span>
              </div>
              <button class="art-btn run" data-store-open="${escapeHtml(item.id)}">Выбрать квант →</button>
            </div>
          </div>
        `;
      })
      .join('');
  }

  async function openStoreRepoModal(repoId) {
    const modal = $('store-modal');
    const title = $('store-modal-title');
    const body = $('store-modal-body');
    const mmBar = $('store-modal-mmproj');
    const hfLink = $('store-modal-hf-link');
    if (!modal || !body) return;

    storeState.activeModalRepo = repoId;
    storeState.modalData = null;
    if (title) title.textContent = repoId;
    if (hfLink) hfLink.href = `https://huggingface.co/${repoId}`;
    if (mmBar) { mmBar.classList.add('hidden'); mmBar.innerHTML = ''; }
    body.innerHTML = '<div class="store-empty">Загружаем доступные GGUF-квантизации и размеры с Hugging Face...</div>';
    modal.classList.remove('hidden');

    try {
      const r = await fetch(`/api/store/files?repo=${encodeURIComponent(repoId)}`);
      const d = await r.json();
      if (!d.ok) throw new Error(d.error || 'Не удалось получить файлы');
      storeState.modalData = d;
      renderStoreModalVariants();
    } catch (err) {
      body.innerHTML = `<div class="store-empty">Ошибка: ${escapeHtml(err.message)}</div>`;
    }
  }

  function renderStoreModalVariants() {
    const d = storeState.modalData;
    const body = $('store-modal-body');
    const mmBar = $('store-modal-mmproj');
    if (!d || !body) return;

    if (mmBar) {
      if (Array.isArray(d.mmprojFiles) && d.mmprojFiles.length > 0) {
        const bestMm = d.mmprojFiles[0];
        mmBar.classList.remove('hidden');
        mmBar.innerHTML = `
          <label class="switch-inline" style="cursor:pointer;">
            <input type="checkbox" id="store-mmproj-chk" checked data-mmproj-path="${escapeHtml(bestMm.path)}" data-mmproj-bytes="${bestMm.sizeBytes}" />
            <span>${uiIco('eye')} Vision-модель! Скачать вместе с <strong>${escapeHtml(bestMm.filename)}</strong> (${bestMm.sizeGB} ГБ)</span>
          </label>
          <span class="sub-label">${bestMm.installed ? '✓ mmproj уже скачан' : 'для работы зрения'}</span>
        `;
      } else {
        mmBar.classList.add('hidden');
      }
    }

    const variants = d.variants || [];
    if (variants.length === 0) {
      body.innerHTML = '<div class="store-empty">В этом репозитории не найдено .gguf файлов.</div>';
      return;
    }

    const dlMap = new Map((state.activeDownloads || []).map((x) => [x.id, x]));
    body.innerHTML = variants
      .map((v, idx) => {
        const taskId = `${d.repo}::${v.filename}`;
        const dl = dlMap.get(taskId);
        const isDownloading = dl && dl.status === 'downloading';
        const isDone = v.installed || (dl && dl.status === 'done');
        const fit = v.gpuFit || { level: 'unknown', label: '' };
        const fitIcon = fit.level === 'full' ? '● ' : fit.level === 'partial' ? '◐ ' : fit.level === 'ram' ? '○ ' : '';
        const actionBtn = isDownloading
          ? `<span class="fit-pill rec">↓ ${dl.percent}% (${dl.speedMBs} МБ/с)</span><button class="art-btn" data-dl-cancel="${escapeHtml(taskId)}">✕</button>`
          : isDone
            ? `<span class="fit-pill full">✓ Скачано</span>`
            : `<button class="art-btn run" data-dl-start-idx="${idx}">⬇ Скачать</button>`;

        return `
          <div class="quant-row ${v.recommended ? 'recommended' : ''}">
            <div class="quant-left">
              <div class="quant-title-line">
                <span class="quant-name">${escapeHtml(v.quant || 'GGUF')}</span>
                ${v.recommended ? '<span class="fit-pill rec">★ Рекомендуем</span>' : ''}
                ${fit.label ? `<span class="fit-pill ${escapeHtml(fit.level)}">${fitIcon}${escapeHtml(fit.label)}</span>` : ''}
                ${v.partCount > 1 ? `<span class="store-badge">${v.partCount} частей</span>` : ''}
              </div>
              <div class="quant-file" title="${escapeHtml(v.path)}">${escapeHtml(v.filename)}</div>
            </div>
            <div class="quant-right">
              <span class="quant-size">${v.sizeGB} ГБ</span>
              ${actionBtn}
            </div>
          </div>
        `;
      })
      .join('');
  }

  function renderStoreDownloads() {
    const downloads = state.activeDownloads || [];
    const running = downloads.filter((d) => d.status === 'downloading');
    const visible = downloads.filter((d) => d.status === 'downloading' || d.status === 'done' || d.status === 'error').slice(0, 5);

    // Notify once when a download finishes + refresh local models list!
    let newlyFinished = false;
    for (const d of downloads) {
      if (d.status === 'done' && !storeState.notifiedDoneIds.has(d.id)) {
        storeState.notifiedDoneIds.add(d.id);
        newlyFinished = true;
        showToast(`✓ Модель ${d.filename} скачана и готова к загрузке!`, 4500);
      }
    }
    if (newlyFinished) {
      refreshStatus();
    }

    // Update topbar tab pill badge even when user is in Chat tab
    const tabBadge = $('store-dl-badge');
    if (tabBadge) {
      if (running.length > 0) {
        tabBadge.textContent = `↓ ${Math.round(running[0].percent)}%`;
        tabBadge.classList.remove('hidden');
      } else {
        tabBadge.classList.add('hidden');
      }
    }

    const box = $('store-downloads-box');
    const list = $('store-downloads-list');
    if (!box || !list) return;
    if (visible.length === 0) {
      box.classList.add('hidden');
      list.innerHTML = '';
      return;
    }
    box.classList.remove('hidden');
    list.innerHTML = visible
      .map((d) => {
        const dlGB = (d.downloadedBytes / (1024 ** 3)).toFixed(2);
        const totGB = d.totalBytes ? (d.totalBytes / (1024 ** 3)).toFixed(2) : '?';
        const eta = d.status === 'downloading' && d.etaSec ? ` · ~${formatEta(d.etaSec)}` : '';
        const rightCtrl =
          d.status === 'downloading'
            ? `<span>${dlGB} / ${totGB} ГБ · ${d.speedMBs} МБ/с${eta}</span><button class="art-btn" data-dl-cancel="${escapeHtml(d.id)}">✕ Отмена</button>`
            : d.status === 'done'
              ? `<span style="color:#3dff8b;">✓ Готово (${dlGB} ГБ)</span><button class="art-btn run" data-store-load-file="${escapeHtml(d.filename)}">▶ Загрузить в GPU</button>`
              : `<span style="color:#ff6b81;">✕ ${escapeHtml(d.error || 'Ошибка')}</span>`;
        return `
          <div class="store-dl-item">
            <div class="store-dl-row">
              <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;"><strong>${escapeHtml(d.currentFile || d.filename)}</strong>${d.totalFiles > 1 ? ` (${d.completedFiles + (d.status === 'done' ? 0 : 1)}/${d.totalFiles})` : ''}</span>
              <div class="field-row gap">${rightCtrl}</div>
            </div>
            <div class="store-dl-bar"><div class="store-dl-fill" style="width:${d.status === 'done' ? 100 : d.percent}%"></div></div>
          </div>
        `;
      })
      .join('');

    if (storeState.modalData && !$('store-modal')?.classList.contains('hidden')) {
      renderStoreModalVariants();
    }
  }

  async function pollStoreDownloads() {
    try {
      const r = await fetch('/api/store/downloads');
      const d = await r.json();
      if (d.ok && Array.isArray(d.downloads)) {
        state.activeDownloads = d.downloads;
        renderStoreDownloads();
      }
    } catch {}
  }

  // Store UI Event Wiring
  $('btn-store-search')?.addEventListener('click', () => {
    storeState.query = ($('store-search-input')?.value || '').trim();
    fetchStoreModels();
  });
  $('store-search-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      storeState.query = e.target.value.trim();
      fetchStoreModels();
    }
  });
  $('store-sort-select')?.addEventListener('change', (e) => {
    storeState.sort = e.target.value;
    fetchStoreModels();
  });
  $('store-cats')?.addEventListener('click', (e) => {
    const btn = e.target.closest('.store-cat');
    if (!btn) return;
    $('store-cats').querySelectorAll('.store-cat').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    storeState.category = btn.dataset.cat || 'featured';
    if (storeState.category === 'installed') {
      storeState.query = '';
      if ($('store-search-input')) $('store-search-input').value = '';
    }
    fetchStoreModels();
  });

  $('store-grid')?.addEventListener('click', async (e) => {
    const loadBtn = e.target.closest('[data-store-load]');
    if (loadBtn) {
      e.stopPropagation();
      const id = loadBtn.dataset.storeLoad;
      state.selectedModel = id;
      localStorage.setItem('eye_studio_model', id);
      renderModelSelect();
      switchTab('chat');
      await loadSelectedModel();
      return;
    }
    const delBtn = e.target.closest('[data-store-del-local]');
    if (delBtn) {
      e.stopPropagation();
      const p = delBtn.dataset.storeDelLocal;
      const fname = p.split(/[\\/]/).pop();
      if (!confirm(`Удалить локальную модель "${fname}" с диска?`)) return;
      const r = await fetch('/api/store/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: p })
      });
      const d = await r.json();
      if (d.ok) {
        showToast(`Удалено ${d.deleted} (${d.freedGB} ГБ)`);
        await refreshStatus();
        renderInstalledStoreGrid();
      } else {
        showToast('Ошибка: ' + (d.error || ''), 3500);
      }
      return;
    }
    const card = e.target.closest('[data-store-repo]');
    if (card) {
      openStoreRepoModal(card.dataset.storeRepo);
    }
  });

  $('store-modal-body')?.addEventListener('click', async (e) => {
    const cancelBtn = e.target.closest('[data-dl-cancel]');
    if (cancelBtn) {
      await fetch('/api/store/download/cancel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: cancelBtn.dataset.dlCancel })
      });
      showToast('Загрузка отменена');
      pollStoreDownloads();
      return;
    }
    const startBtn = e.target.closest('[data-dl-start-idx]');
    if (!startBtn || !storeState.modalData) return;
    const v = storeState.modalData.variants[Number(startBtn.dataset.dlStartIdx)];
    if (!v) return;
    const mmChk = $('store-mmproj-chk');
    const mmPath = mmChk && mmChk.checked ? mmChk.dataset.mmprojPath : '';
    const mmBytes = mmChk && mmChk.checked ? Number(mmChk.dataset.mmprojBytes || 0) : 0;
    startBtn.disabled = true;
    startBtn.textContent = 'Старт...';
    const r = await fetch('/api/store/download', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        repo: storeState.modalData.repo,
        filename: v.filename,
        parts: v.parts,
        mmprojPath: mmPath,
        totalBytes: (v.sizeBytes || 0) + mmBytes
      })
    });
    const d = await r.json();
    if (d.ok) {
      showToast(`Скачивание ${v.filename} началось!`, 2600);
      pollStoreDownloads();
    } else {
      showToast('Ошибка скачивания: ' + (d.error || ''), 3500);
      startBtn.disabled = false;
      startBtn.textContent = '⬇ Скачать';
    }
  });

  $('store-downloads-list')?.addEventListener('click', async (e) => {
    const cancelBtn = e.target.closest('[data-dl-cancel]');
    if (cancelBtn) {
      await fetch('/api/store/download/cancel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: cancelBtn.dataset.dlCancel })
      });
      showToast('Загрузка отменена');
      pollStoreDownloads();
      return;
    }
    const loadFileBtn = e.target.closest('[data-store-load-file]');
    if (loadFileBtn) {
      const fname = loadFileBtn.dataset.storeLoadFile;
      await refreshStatus();
      const found = (state.models || []).find((m) => m.fileName === fname || m.id === fname.replace(/\.gguf$/i, ''));
      if (found) {
        state.selectedModel = found.id;
        localStorage.setItem('eye_studio_model', found.id);
        renderModelSelect();
        switchTab('chat');
        await loadSelectedModel();
      } else {
        showToast('Модель скачана — нажми «Обновить список» сверху', 3000);
      }
    }
  });

  $('btn-store-modal-close')?.addEventListener('click', () => $('store-modal')?.classList.add('hidden'));
  $('store-modal')?.addEventListener('click', (e) => {
    if (e.target === $('store-modal')) $('store-modal').classList.add('hidden');
  });

  // === Local OpenAI API Server Tab ===
  let apiSrvSyncedOnce = false;
  function renderApiServerUI() {
    const s = state.apiServer || { running: false, port: 1234, host: '127.0.0.1', cors: true, jitLoad: true, requestCount: 0 };
    const dot = $('api-tab-dot');
    const badge = $('api-srv-badge');
    const btn = $('btn-api-toggle');

    if (dot) dot.classList.toggle('online', !!s.running);
    if (badge) {
      badge.classList.toggle('online', !!s.running);
      badge.textContent = s.running ? `ONLINE :${s.port}` : 'ОСТАНОВЛЕН';
    }
    if (btn) {
      btn.classList.toggle('stop', !!s.running);
      btn.textContent = s.running ? '■ Остановить сервер' : '▶ Запустить сервер';
    }
    if (!apiSrvSyncedOnce || s.running) {
      if ($('api-port')) $('api-port').value = s.port || 1234;
      if ($('api-host')) $('api-host').value = s.host || '127.0.0.1';
      if ($('api-cors')) $('api-cors').checked = s.cors !== false;
      if ($('api-jit')) $('api-jit').checked = s.jitLoad !== false;
      apiSrvSyncedOnce = true;
    }
    const displayHost = (s.host === '0.0.0.0' ? '127.0.0.1' : s.host) || '127.0.0.1';
    const port = Number($('api-port')?.value) || s.port || 1234;
    if ($('api-base-url')) $('api-base-url').textContent = `http://${displayHost}:${port}/v1`;
    if ($('api-chat-url')) $('api-chat-url').textContent = `http://${displayHost}:${port}/v1/chat/completions`;
    if ($('api-req-count')) $('api-req-count').textContent = String(s.requestCount || 0);
  }

  let srvLogView = 'api'; // 'api' | 'engine'
  $('srv-log-tab-api')?.addEventListener('click', () => {
    srvLogView = 'api';
    $('srv-log-tab-api').classList.add('active');
    $('srv-log-tab-eng').classList.remove('active');
    refreshApiLogs();
  });
  $('srv-log-tab-eng')?.addEventListener('click', () => {
    srvLogView = 'engine';
    $('srv-log-tab-eng').classList.add('active');
    $('srv-log-tab-api').classList.remove('active');
    refreshApiLogs();
  });

  async function refreshApiLogs() {
    if (activeTab !== 'server') return;
    try {
      const r = await fetch('/api/apiserver/logs');
      const d = await r.json();

      // Update Live Model & Token Monitor Card
      const mDot = $('srv-model-dot');
      const mName = $('srv-model-name');
      const gBadge = $('srv-gen-badge');
      const tokEl = $('srv-live-tokens');
      const tpsEl = $('srv-live-tps');
      const ctxEl = $('srv-live-ctx');
      const gpuEl = $('srv-live-gpu');

      const lm = d.loadedModel;
      const slot = d.slot;
      const isGen = !!(slot && slot.is_processing);

      if (mDot && mName) {
        if (lm && d.engineStatus === 'ready') {
          mDot.className = isGen ? 'dot loading' : 'dot online';
          mName.textContent = `${lm.id} (${lm.quantization} · ${formatNum(lm.context_length)} ctx)`;
        } else if (d.engineStatus === 'loading') {
          mDot.className = 'dot loading';
          mName.textContent = 'Загрузка модели...';
        } else {
          mDot.className = 'dot offline';
          mName.textContent = 'Модель не загружена (выбери сверху и нажми «Загрузить»)';
        }
      }

      if (gBadge) {
        gBadge.className = 'srv-badge' + (isGen ? ' generating' : lm ? ' online' : '');
        gBadge.textContent = isGen ? '⚡ ГЕНЕРИРУЕТ ТОКЕНЫ' : lm ? '○ ПРОСТОЙ (IDLE)' : 'НЕТ МОДЕЛИ';
      }

      if (tokEl) {
        tokEl.textContent = slot ? `${formatNum(slot.n_decoded)} tok` : '0 tok';
      }
      if (tpsEl) {
        tpsEl.textContent = d.liveTps > 0 ? `${Number(d.liveTps).toFixed(1)} tok/s` : '— tok/s';
      }
      if (ctxEl) {
        const usedCtx = slot ? (slot.n_prompt_tokens + slot.n_decoded) : 0;
        const maxCtx = slot ? slot.n_ctx : (lm?.context_length || 0);
        ctxEl.textContent = maxCtx > 0 ? `${formatNum(usedCtx)} / ${formatNum(maxCtx)}` : '—';
      }
      if (gpuEl && d.gpu) {
        const uGB = (d.gpu.vramUsedMB / 1024).toFixed(1);
        const tGB = (d.gpu.vramTotalMB / 1024).toFixed(0);
        gpuEl.textContent = `${d.gpu.utilPct}% · ${uGB}/${tGB} GB · ${d.gpu.tempC}°C`;
      }

      // Render API logs or raw Engine token logs
      const box = $('api-logs-box');
      if (!box) return;
      const wasBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 60;

      if (srvLogView === 'engine') {
        const elogs = d.engineLogs || [];
        if (elogs.length === 0) {
          box.innerHTML = '<div class="log-line dim">Логи движка пусты. Загрузи модель, чтобы видеть вывод llama.cpp.</div>';
        } else {
          box.innerHTML = elogs
            .map((line) => {
              const cls = /tg\s*=|eval time|n_gen/i.test(line) ? 'ok' : /error|fail/i.test(line) ? 'err' : 'sys';
              return `<div class="log-line ${cls}">${escapeHtml(line)}</div>`;
            })
            .join('');
        }
      } else {
        const list = d.logs || [];
        if (list.length === 0) {
          box.innerHTML = '<div class="log-line dim">Логи пусты. Запусти сервер и отправь запрос на http://127.0.0.1:1234/v1.</div>';
        } else {
          box.innerHTML = list
            .map((it) => `<div class="log-line ${escapeHtml(it.level || 'info')}">[${escapeHtml(it.ts)}] ${escapeHtml(it.msg)}</div>`)
            .join('');
        }
      }
      if (wasBottom) box.scrollTop = box.scrollHeight;
    } catch {}
  }

  $('btn-api-toggle').addEventListener('click', async () => {
    const btn = $('btn-api-toggle');
    btn.disabled = true;
    try {
      if (state.apiServer && state.apiServer.running) {
        await fetch('/api/apiserver/stop', { method: 'POST' });
        showToast('API-сервер остановлен');
      } else {
        const payload = {
          port: Number($('api-port').value) || 1234,
          host: $('api-host').value || '127.0.0.1',
          cors: $('api-cors').checked,
          jitLoad: $('api-jit').checked
        };
        const r = await fetch('/api/apiserver/start', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        const d = await r.json();
        if (d.ok) showToast(`API-сервер запущен на :${d.port}`);
        else showToast('Ошибка: ' + (d.error || 'порт занят'), 4000);
      }
      await refreshStatus();
      await refreshApiLogs();
    } finally {
      btn.disabled = false;
    }
  });

  $('btn-copy-baseurl').addEventListener('click', () => {
    navigator.clipboard.writeText($('api-base-url').textContent);
    showToast('Base URL скопирован');
  });

  $('btn-copy-python').addEventListener('click', () => {
    const base = $('api-base-url').textContent;
    const model = state.selectedModel || 'local-model';
    const snippet = `from openai import OpenAI\n\nclient = OpenAI(base_url="${base}", api_key="eye-studio")\nresp = client.chat.completions.create(\n    model="${model}",\n    messages=[{"role": "user", "content": "Привет!"}]\n)\nprint(resp.choices[0].message.content)`;
    navigator.clipboard.writeText(snippet);
    showToast('Python-пример скопирован');
  });

  $('btn-clear-api-logs').addEventListener('click', async () => {
    await fetch('/api/apiserver/logs/clear', { method: 'POST' });
    refreshApiLogs();
  });

  // === Bottom-Left TG Python Scripts Quick Launcher ===
  let activeLogScriptPath = null;

  function formatUptime(startedAt) {
    if (!startedAt) return '';
    const s = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
    const m = Math.floor(s / 60);
    const sec = s % 60;
    return `${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
  }

  function renderTgDirs() {
    const list = $('tg-dirs-list');
    if (!list) return;
    list.innerHTML = '';
    for (const dir of state.tgDirs || []) {
      const row = document.createElement('div');
      row.className = 'dir-row';
      row.innerHTML = `<span class="dir-path" title="${escapeHtml(dir)}">${escapeHtml(dir)}</span><button class="link-btn danger" title="Убрать">✕</button>`;
      row.querySelector('button').addEventListener('click', async () => {
        await fetch('/api/tg/dirs', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ remove: dir })
        });
        refreshStatus();
      });
      list.appendChild(row);
    }
  }

  function renderTgScripts() {
    const box = $('tg-scripts-list');
    if (!box) return;
    const scripts = state.tgScripts || [];
    if (scripts.length === 0) {
      box.innerHTML = '<div class="tg-empty">Нет .py скриптов. Нажми ⚙ чтобы указать папку.</div>';
      return;
    }
    box.innerHTML = '';
    for (const sc of scripts) {
      const isRun = sc.status === 'running';
      const isErr = sc.status === 'error';
      const card = document.createElement('div');
      card.className = `tg-card ${isRun ? 'running' : isErr ? 'error' : ''}`;
      const meta = isRun
        ? `${sc.folder} · ${formatUptime(sc.startedAt)}`
        : isErr
          ? `${sc.folder} · ошибка (${sc.exitCode ?? '!'})`
          : sc.folder;
      card.innerHTML = `
        <div class="tg-card-left">
          <span class="dot ${isRun ? 'online' : isErr ? 'offline' : ''}"></span>
          <div class="tg-card-info">
            <div class="tg-card-name" title="${escapeHtml(sc.id)}">${escapeHtml(sc.name)}</div>
            <div class="tg-card-meta">${escapeHtml(meta)}</div>
          </div>
        </div>
        <div class="tg-card-btns">
          <button class="mini-icon-btn btn-tg-log" title="Смотреть логи">≡</button>
          <button class="tg-run-btn ${isRun ? 'stop' : ''}" title="${isRun ? 'Остановить' : 'Запустить'}">${isRun ? '■' : '▶'}</button>
        </div>
      `;
      card.querySelector('.tg-run-btn').addEventListener('click', async () => {
        if (isRun) {
          await fetch('/api/tg/stop', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ path: sc.id })
          });
          showToast(`Остановлен ${sc.name}`);
        } else {
          const r = await fetch('/api/tg/run', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ path: sc.id })
          });
          const d = await r.json();
          if (d.ok) showToast(`Запущен ${sc.name}`);
          else showToast('Ошибка: ' + (d.error || ''), 4000);
        }
        refreshStatus();
      });
      card.querySelector('.btn-tg-log').addEventListener('click', () => openTgLogModal(sc));
      box.appendChild(card);
    }
  }

  function openTgLogModal(sc) {
    activeLogScriptPath = sc.id;
    $('tg-modal-title').textContent = `${sc.name} (${sc.folder})`;
    $('tg-log-modal').classList.remove('hidden');
    refreshTgLogModal();
  }

  async function refreshTgLogModal() {
    if (!activeLogScriptPath || $('tg-log-modal').classList.contains('hidden')) return;
    try {
      const r = await fetch(`/api/tg/logs?path=${encodeURIComponent(activeLogScriptPath)}`);
      const d = await r.json();
      const isRun = d.status === 'running';
      $('tg-modal-dot').className = `dot ${isRun ? 'online' : d.status === 'error' ? 'offline' : ''}`;
      const btn = $('btn-tg-modal-toggle');
      btn.textContent = isRun ? '■ Остановить' : '▶ Запустить';
      btn.classList.toggle('stop', isRun);
      const box = $('tg-modal-logs');
      const wasBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
      if (!d.logs || d.logs.length === 0) {
        box.innerHTML = '<div class="log-line dim">Скрипт ещё не выводил логи. Нажми «Запустить».</div>';
      } else {
        box.innerHTML = d.logs
          .map((l) => `<div class="log-line ${escapeHtml(l.stream || 'out')}">[${escapeHtml(l.ts)}] ${escapeHtml(l.text)}</div>`)
          .join('');
      }
      if (wasBottom) box.scrollTop = box.scrollHeight;
    } catch {}
  }

  $('btn-tg-modal-close').addEventListener('click', () => {
    $('tg-log-modal').classList.add('hidden');
    activeLogScriptPath = null;
  });

  $('tg-log-modal').addEventListener('click', (e) => {
    if (e.target === $('tg-log-modal')) {
      $('tg-log-modal').classList.add('hidden');
      activeLogScriptPath = null;
    }
  });

  $('btn-tg-modal-toggle').addEventListener('click', async () => {
    if (!activeLogScriptPath) return;
    const sc = (state.tgScripts || []).find((x) => x.id === activeLogScriptPath);
    const isRun = sc && sc.status === 'running';
    await fetch(isRun ? '/api/tg/stop' : '/api/tg/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: activeLogScriptPath })
    });
    await refreshStatus();
    refreshTgLogModal();
  });

  $('btn-tg-config').addEventListener('click', () => {
    $('tg-dir-panel').classList.toggle('hidden');
  });

  $('btn-tg-refresh').addEventListener('click', () => {
    refreshStatus();
    showToast('Список TG-скриптов обновлён');
  });

  $('btn-add-tg-dir').addEventListener('click', async () => {
    const inp = $('new-tg-dir');
    const dir = inp.value.trim();
    if (!dir) return;
    const r = await fetch('/api/tg/dirs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ add: dir })
    });
    const d = await r.json();
    if (d.ok) {
      inp.value = '';
      showToast('Папка TG-скриптов добавлена');
      refreshStatus();
    } else {
      showToast('Ошибка: ' + (d.error || 'неверный путь'), 3500);
    }
  });

  // === Generated Images Disk Storage & Cleanup ===
  function renderGeneratedStorage() {
    const info = $('gen-storage-info');
    const btn = $('btn-clear-generated');
    const gs = state.generatedStats || { count: 0, sizeMB: 0 };
    if (info) {
      info.textContent = gs.count > 0 ? `${gs.count} шт · ${gs.sizeMB.toFixed(1)} МБ` : 'Пусто (0 МБ)';
    }
    if (btn) {
      btn.disabled = gs.count === 0;
      btn.style.opacity = gs.count === 0 ? '0.45' : '1';
    }
  }

  $('btn-clear-generated')?.addEventListener('click', async () => {
    const gs = state.generatedStats || { count: 0, sizeMB: 0 };
    if (!gs.count) {
      showToast('Папка генераций уже пуста');
      return;
    }
    const ok = confirm(`Удалить все сгенерированные изображения (${gs.count} шт, ${gs.sizeMB.toFixed(1)} МБ) с диска безвозвратно?`);
    if (!ok) return;
    try {
      const r = await fetch('/api/generated/clear', { method: 'POST' });
      const d = await r.json();
      if (d.ok) {
        state.generatedStats = d.remaining || { count: 0, sizeMB: 0, dir: gs.dir || '' };
        renderGeneratedStorage();
        // Also clear cached vision thumbnails of deleted generated images in chat history
        for (const c of state.chats || []) {
          for (const m of c.messages || []) {
            if (m.visionGeneratedImages) delete m.visionGeneratedImages;
          }
        }
        persistChats();
        renderMessages();
        showToast(`Удалено ${d.deletedCount} файлов (${d.freedMB.toFixed(1)} МБ) с диска`, 3500);
      } else {
        showToast('Ошибка очистки: ' + (d.error || ''), 3500);
      }
    } catch (e) {
      showToast('Ошибка очистки: ' + e.message, 3500);
    }
  });

  // === Lightbox for Inline Chat Images ===
  let activeLightboxLocalPath = '';
  function openLightbox(src, orig, caption) {
    const lb = $('img-lightbox');
    if (!lb) return;
    $('lightbox-img').src = src;
    $('lightbox-open').href = orig || src;
    $('lightbox-caption').textContent = caption || orig || '';
    const delBtn = $('btn-lightbox-delete');
    const genDir = (state.generatedStats && state.generatedStats.dir) || '';
    const isGenLocal =
      orig &&
      genDir &&
      orig.replace(/\//g, '\\').toLowerCase().startsWith(genDir.replace(/\//g, '\\').toLowerCase());
    activeLightboxLocalPath = isGenLocal ? orig : '';
    if (delBtn) delBtn.classList.toggle('hidden', !isGenLocal);
    lb.classList.remove('hidden');
  }

  function closeLightbox() {
    const lb = $('img-lightbox');
    if (lb) lb.classList.add('hidden');
    activeLightboxLocalPath = '';
  }

  $('btn-lightbox-delete')?.addEventListener('click', async () => {
    if (!activeLightboxLocalPath) return;
    const fileName = activeLightboxLocalPath.split(/[\\/]/).pop() || activeLightboxLocalPath;
    if (!confirm(`Удалить файл "${fileName}" с диска безвозвратно?`)) return;
    try {
      const r = await fetch('/api/generated/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: activeLightboxLocalPath })
      });
      const d = await r.json();
      if (d.ok) {
        if (d.remaining) state.generatedStats = d.remaining;
        renderGeneratedStorage();
        closeLightbox();
        renderMessages();
        showToast(`Файл ${d.deleted} удалён с диска (${d.freedMB} МБ)`, 2800);
      } else {
        showToast('Ошибка: ' + (d.error || ''), 3000);
      }
    } catch (e) {
      showToast('Ошибка: ' + e.message, 3000);
    }
  });

  $('messages')?.addEventListener('click', (e) => {
    const img = e.target.closest('.inline-chat-img, .msg-images img');
    if (!img) return;
    openLightbox(img.src, img.dataset.orig || img.src, img.alt || '');
  });

  $('btn-lightbox-close')?.addEventListener('click', closeLightbox);
  $('img-lightbox')?.addEventListener('click', (e) => {
    if (e.target === $('img-lightbox')) closeLightbox();
  });
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeLightbox();
  });

  // Init
  syncParamsUI();
  syncEyeUI();
  loadToolsCatalog();
  loadPresets();
  loadChats();
  refreshStatus().then(async () => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('autoload') === 'qwen36-coding') {
      history.replaceState({}, '', '/');
      const target = state.models.find((m) => /qwen3\.6.*35b/i.test(m.id));
      if (target) {
        state.selectedModel = target.id;
        localStorage.setItem('eye_studio_model', target.id);
        state.params.context_length = 32768;
        state.params.gpu_offload = '18';
        state.params.kv_cache = 'q8_0';
        state.params.flash_attn = true;
        state.params.temperature = 0.6;
        state.params.top_p = 0.95;
        state.params.top_k = 20;
        state.params.repeat_penalty = 1.0;
        saveParams();
        syncParamsUI();
        renderModelSelect();
        renderModelCaps();
        updateContextMeter();

        // Start local OpenAI API server on :1234 if not running
        if (!state.apiServer || !state.apiServer.running) {
          fetch('/api/apiserver/start', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ port: 1234, host: '127.0.0.1', cors: true, jitLoad: true })
          }).catch(() => {});
        }

        // Load Qwen3.6-35B-A3B with optimized Coding settings if not already loaded
        if (!(state.engineStatus === 'ready' && state.loadedModel && state.loadedModel.id === target.id && state.loadedModel.context_length === 32768)) {
          state.loadingModel = true;
          const status = $('load-status');
          const btn = $('btn-load-model');
          const quickBtn = $('btn-quick-load');
          if (btn) btn.disabled = true;
          if (quickBtn) { quickBtn.classList.remove('hidden'); quickBtn.disabled = true; quickBtn.textContent = 'Загрузка...'; }
          startLoadProgressPolling(target.id);
          try {
            const r = await fetch('/api/models/load', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                model: target.id,
                context_length: 32768,
                gpu_layers: '18',
                kv_cache: 'q8_0',
                flash_attn: true,
                threads: 6,
                batch_size: 2048,
                ubatch_size: 512
              })
            });
            const d = await r.json();
            if (d.ok) {
              if (status) status.textContent = 'Qwen3.6 Coding готов! (32K · API :1234)';
              showLoadBanner(target.id, 'Готово! (API :1234 активен)', 100, 0, '');
              setTimeout(hideLoadBanner, 800);
              showToast('Qwen3.6 Coding загружена + API :1234 запущен!', 3500);
            } else {
              hideLoadBanner();
              showToast('Ошибка загрузки Qwen3.6: ' + (d.error || ''), 5000);
            }
          } finally {
            state.loadingModel = false;
            if (btn) btn.disabled = false;
            if (quickBtn) quickBtn.disabled = false;
            await refreshStatus();
          }
        } else {
          showToast('Qwen3.6 Coding уже загружена · API :1234 активен!', 3000);
          refreshStatus();
        }
      }
    }
  });
  setInterval(refreshStatus, 3500);
  setInterval(() => {
    if (activeTab === 'server') refreshApiLogs();
    if (activeLogScriptPath) refreshTgLogModal();
    if ((state.activeDownloads || []).some((d) => d.status === 'downloading')) pollStoreDownloads();
  }, 750);
})();
