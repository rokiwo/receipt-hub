(function () {
  'use strict';

  const STORAGE_KEY_CFG = 'receipt_hub_v1_config';
  const DEFAULT_API_URL = 'https://script.google.com/macros/s/AKfycbyY3xqAnhJdvk9gd8Tf1ZU36cp_764ChF9tW7ZGlg8jK5a6y8-9Ssi4EcfB5UfA_dfBCQ/exec';
  const MAX_IMAGES = 5;

  const KAKEIBO_CATEGORIES = [
    '食費',
    '日用品・家族',
    '衣服・美容',
    '医療・保険',
    '趣味・娯楽・交際',
    '自動車',
    'その他・雑費'
  ];

  const FRIDGE_CATEGORIES = [
    '肉',
    '魚',
    '卵',
    '乳製品',
    '野菜',
    '加工品',
    '主食',
    '乾物',
    '調味料'
  ];

  const PAYMENT_ACCOUNTS = [
    { id: 'acc-cash-wallet', label: '👛 現金' },
    { id: 'acc-emoney-paypay', label: '📱 PayPay' },
    { id: 'acc-card-main', label: '💳 クレジットカード' },
    { id: 'acc-emoney-halows', label: '🛒 ハローズカード' },
    { id: 'acc-emoney-trial', label: '🛒 トライアルカード' },
    { id: 'acc-bank-minato', label: '🏦 みなと銀行' },
    { id: 'acc-bank-ja', label: '🏦 JAバンク' },
    { id: 'acc-bank-smbc', label: '🏦 三井住友銀行' }
  ];

  const state = {
    config: loadConfig(),
    selectedFiles: [], // { name, mimeType, base64, dataUrl }
    batches: [],
    openTasks: [],
    activeBatch: null, // { batchId, createdAt, status, data, stepState }
    isCommitting: false,
    view: 'home' // 'home' | 'review'
  };

  // --- Config ---
  function loadConfig() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY_CFG);
      if (raw) {
        const parsed = JSON.parse(raw);
        return {
          apiUrl: String(parsed.apiUrl || DEFAULT_API_URL).trim(),
          passcode: String(parsed.passcode || '').trim(),
          owner: String(parsed.owner || '').trim()
        };
      }
    } catch (ignore) {}
    return { apiUrl: DEFAULT_API_URL, passcode: '', owner: '' };
  }

  function saveConfig(next) {
    state.config = {
      apiUrl: String(next.apiUrl || DEFAULT_API_URL).trim(),
      passcode: String(next.passcode || '').trim(),
      owner: String(next.owner || '').trim()
    };
    localStorage.setItem(STORAGE_KEY_CFG, JSON.stringify(state.config));
  }

  function ownerDisplayName(owner) {
    if (owner === 'yuto') return 'ゆうと';
    if (owner === 'saya') return 'さや';
    return '未設定';
  }

  // --- Toast & Loading ---
  let toastTimer = null;
  function showToast(msg) {
    const el = document.getElementById('toast');
    if (!el) return;
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 3200);
  }

  function setLoading(show, text) {
    const ov = document.getElementById('loadingOverlay');
    const tx = document.getElementById('loadingText');
    if (tx && text) tx.textContent = text;
    if (ov) ov.hidden = !show;
  }

  // --- 戻るボタンでホームに戻らないガード ---
  function setupBackButtonGuard() {
    try {
      history.replaceState({ receiptHubGuard: 'root' }, '');
      history.pushState({ receiptHubGuard: 'stay' }, '');
    } catch (ignore) {}

    window.addEventListener('popstate', () => {
      const settingsModal = document.getElementById('settingsModal');
      if (settingsModal && !settingsModal.hidden) {
        settingsModal.hidden = true;
        pushGuardState();
        return;
      }
      if (state.view === 'review') {
        showHomeView();
        pushGuardState();
        return;
      }
      // トップ画面ではアプリ終了（ホームへ戻る）をブロックして踏みとどまる
      pushGuardState();
      showToast('誤操作防止のため戻るボタンを無効にしています');
    });
  }

  function pushGuardState() {
    try {
      history.pushState({ receiptHubGuard: 'stay', t: Date.now() }, '');
    } catch (ignore) {}
  }

  // --- API通信 ---
  async function apiGet(action, params = {}) {
    if (!state.config.apiUrl) throw new Error('GAS URLが未設定です');
    const qs = new URLSearchParams(Object.assign({
      action,
      passcode: state.config.passcode,
      owner: state.config.owner
    }, params));
    const sep = state.config.apiUrl.includes('?') ? '&' : '?';
    const res = await fetch(state.config.apiUrl + sep + qs.toString(), { method: 'GET' });
    const data = await res.json();
    if (!data || data.status === 'error') {
      throw new Error((data && data.message) || '通信エラーが発生しました');
    }
    return data;
  }

  async function apiPost(action, body = {}) {
    if (!state.config.apiUrl) throw new Error('GAS URLが未設定です');
    const res = await fetch(state.config.apiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(Object.assign({
        action,
        passcode: state.config.passcode,
        owner: state.config.owner
      }, body))
    });
    const data = await res.json();
    if (!data || data.status === 'error') {
      throw new Error((data && data.message) || 'サーバーエラーが発生しました');
    }
    return data;
  }

  // --- 画像圧縮（GASサイズ制限＆トークン節約: 長辺1024px・JPEG 0.75） ---
  function compressImage(file, maxDim = 1024, quality = 0.75) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('画像の読み込みに失敗しました'));
      reader.onload = () => {
        const img = new Image();
        img.onerror = () => reject(new Error('画像形式を処理できませんでした'));
        img.onload = () => {
          const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
          const canvas = document.createElement('canvas');
          canvas.width = Math.max(1, Math.round(img.width * scale));
          canvas.height = Math.max(1, Math.round(img.height * scale));
          const ctx = canvas.getContext('2d');
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          const dataUrl = canvas.toDataURL('image/jpeg', quality);
          resolve({
            name: file.name || 'receipt.jpg',
            mimeType: 'image/jpeg',
            dataUrl,
            base64: dataUrl.split(',')[1]
          });
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
  }

  // --- データ読込 ---
  async function loadBatches(silent = false) {
    if (!state.config.passcode || !state.config.owner) {
      openSettingsModal();
      showToast('最初に利用者（ゆうと／さや）と合言葉を設定してください');
      return;
    }
    if (!silent) document.getElementById('syncStatusText').textContent = '同期中...';
    try {
      const data = await apiGet('receiptBatches');
      state.batches = Array.isArray(data.batches) ? data.batches : [];
      state.openTasks = Array.isArray(data.openTasks) ? data.openTasks : [];
      if (data.aiUsage) {
        document.getElementById('aiUsageBadge').textContent =
          `${data.aiUsage.used} / ${data.aiUsage.limit}回（残り ${data.aiUsage.remaining}回）`;
      }
      document.getElementById('modelNameBadge').textContent = data.model || '-';
      const who = ownerDisplayName(state.config.owner);
      document.getElementById('syncStatusText').textContent =
        state.batches.length > 0 ? `👤 ${who} / 確認待ち ${state.batches.length}件` : `👤 ${who} / 最新の状態です`;
      renderHome();
    } catch (err) {
      document.getElementById('syncStatusText').textContent = '接続エラー';
      showToast(err.message);
      if (/合言葉|パスコード/.test(err.message)) {
        openSettingsModal();
      }
    }
  }

  // --- View切替 ---
  function showHomeView() {
    state.view = 'home';
    state.activeBatch = null;
    document.getElementById('homeView').hidden = false;
    document.getElementById('reviewView').hidden = true;
    document.getElementById('backToHomeBtn').hidden = true;
    renderHome();
  }

  function openReviewView(batch) {
    state.view = 'review';
    state.activeBatch = JSON.parse(JSON.stringify(batch));
    document.getElementById('homeView').hidden = true;
    document.getElementById('reviewView').hidden = false;
    document.getElementById('backToHomeBtn').hidden = false;
    renderReview();
    window.scrollTo(0, 0);
  }

  // --- ホーム描画 ---
  function renderHome() {
    const alertCard = document.getElementById('pendingAlertCard');
    const listEl = document.getElementById('pendingBatchList');
    const titleEl = document.getElementById('pendingAlertTitle');

    if (state.batches.length > 0) {
      alertCard.hidden = false;
      titleEl.textContent = `未確認のレシートが ${state.batches.length} 件あります`;
      listEl.innerHTML = '';
      state.batches.forEach((b) => {
        const rcpts = (b.data && Array.isArray(b.data.receipts)) ? b.data.receipts : [];
        const stores = rcpts.map((r) => r.storeName || '不明').join('・') || 'レシート';
        const total = rcpts.reduce((sum, r) => sum + Number(r.receiptTotal || 0), 0);
        const hasWarn = rcpts.some((r) => r.needsReview || r.isDuplicate) || b.status === 'partial';
        const st = b.stepState || {};
        const kLabel = st.kakeibo?.status === 'done' ? '💰家計簿:済' : (st.kakeibo?.status === 'discarded' ? '💰家計簿:破棄' : '💰家計簿:未');
        const fLabel = (st.fridge?.status === 'done' && st.tasks?.status === 'done') ? '🥬在庫:済' : (st.fridge?.status === 'discarded' ? '🥬在庫:破棄' : '🥬在庫:未');
        const item = document.createElement('div');
        item.className = 'batch-item';
        item.innerHTML = `
          <div style="min-width:0;">
            <div class="batch-item-title" style="word-break:break-word;">${escapeHtml(stores)} (${rcpts.length}枚 / ¥${total.toLocaleString()})</div>
            <div class="batch-item-sub">${kLabel} ／ ${fLabel}${hasWarn ? ' ・ ⚠️要確認' : ''}</div>
          </div>
          <span class="pill" style="flex-shrink:0;">開く</span>
        `;
        item.addEventListener('click', () => openReviewView(b));
        listEl.appendChild(item);
      });
    } else {
      alertCard.hidden = true;
    }

    renderSelectedPreviews();
  }

  function renderSelectedPreviews() {
    const wrap = document.getElementById('selectedPreviewWrap');
    const grid = document.getElementById('previewGrid');
    const label = document.getElementById('selectedCountLabel');
    if (state.selectedFiles.length === 0) {
      wrap.hidden = true;
      return;
    }
    wrap.hidden = false;
    label.textContent = `${state.selectedFiles.length} / ${MAX_IMAGES}枚 選択中`;
    grid.innerHTML = '';
    state.selectedFiles.forEach((f, idx) => {
      const div = document.createElement('div');
      div.className = 'preview-thumb';
      div.innerHTML = `<img src="${f.dataUrl}" alt="レシート${idx + 1}" /><button class="preview-remove" type="button" aria-label="削除">✕</button>`;
      div.querySelector('.preview-remove').addEventListener('click', () => {
        state.selectedFiles.splice(idx, 1);
        renderSelectedPreviews();
      });
      grid.appendChild(div);
    });
  }

  // --- 確認画面描画 ---
  function renderReview() {
    const batch = state.activeBatch;
    if (!batch || !batch.data) return;
    const receipts = Array.isArray(batch.data.receipts) ? batch.data.receipts : [];
    document.getElementById('reviewBatchMeta').textContent =
      `確認待ち（${receipts.length}枚のレシート）`;

    renderStepStatus(batch.stepState);

    const container = document.getElementById('receiptCardsContainer');
    container.innerHTML = '';

    receipts.forEach((rcpt, rIdx) => {
      const entries = Array.isArray(rcpt.kakeiboEntries) ? rcpt.kakeiboEntries : [];
      const fridgeItems = Array.isArray(rcpt.fridgeItems) ? rcpt.fridgeItems : [];
      const enabledSum = entries
        .filter((e) => e.enabled !== false)
        .reduce((acc, e) => acc + Math.round(Number(e.amount || 0)), 0);
      const diff = enabledSum - Math.round(Number(rcpt.receiptTotal || 0));
      const hasDiff = Number(rcpt.receiptTotal || 0) > 0 && diff !== 0;

      const card = document.createElement('div');
      card.className = 'card receipt-card' + ((rcpt.needsReview || hasDiff) ? ' needs-review' : '');

      let bannersHtml = '';
      if (rcpt.isDuplicate) {
        bannersHtml += `<div class="banner banner-dup">⚠️ 重複警告：同じ「購入日・店舗名・税込合計」の登録履歴がすでにあります。二重登録にご注意ください。</div>`;
      }
      if (rcpt.needsReview || hasDiff) {
        const msg = rcpt.reviewReason || `明細合計(¥${enabledSum.toLocaleString()})とレシート合計(¥${Number(rcpt.receiptTotal || 0).toLocaleString()})に差額(¥${diff > 0 ? '+' + diff : diff})があります`;
        bannersHtml += `<div class="banner banner-warn">🔴 要確認：${escapeHtml(msg)}</div>`;
      }

      const accountOptions = PAYMENT_ACCOUNTS.map((a) =>
        `<option value="${a.id}" ${rcpt.fromAccountId === a.id ? 'selected' : ''}>${a.label}</option>`
      ).join('');

      card.innerHTML = `
        ${bannersHtml}
        <div class="grid-2">
          <div class="field">
            <label>購入日</label>
            <input type="date" data-field="date" value="${escapeHtml(rcpt.date || '')}" />
          </div>
          <div class="field">
            <label>税込合計 (円)</label>
            <input type="number" inputmode="numeric" data-field="receiptTotal" value="${Number(rcpt.receiptTotal || 0)}" />
          </div>
        </div>
        <div class="grid-2">
          <div class="field">
            <label>店舗名</label>
            <input type="text" data-field="storeName" value="${escapeHtml(rcpt.storeName || '')}" />
          </div>
          <div class="field">
            <label>引き落とし先（支払元）</label>
            <select data-field="fromAccountId">${accountOptions}</select>
          </div>
        </div>

        <div class="sub-block">
          <div class="section-head">
            <h3 class="section-title">💰 家計簿（カテゴリ別 税込小計）</h3>
            <span class="diff-pill ${hasDiff ? 'diff-bad' : 'diff-ok'}">
              ${hasDiff ? `差額 ${diff > 0 ? '+' : ''}${diff}円` : '一致'}
            </span>
          </div>
          <div class="kakeibo-entries-wrap"></div>
          <div class="reconcile-box ${hasDiff ? 'bad' : 'ok'}">
            <div class="reconcile-nums">
              <span>カテゴリ税込合計: ¥${enabledSum.toLocaleString()}</span>
              <span>レシート税込合計: ¥${Number(rcpt.receiptTotal || 0).toLocaleString()}</span>
            </div>
            <div class="reconcile-note">
              ${hasDiff
                ? `⚠️ 差額 ${diff > 0 ? '+' : ''}${diff.toLocaleString()}円（外税換算や金額を確認・修正してください）`
                : '✅ カテゴリ合計とレシート税込合計が一致しています'}
            </div>
          </div>
          <button type="button" class="add-row-btn" data-add="kakeibo">＋ カテゴリ行を追加</button>
        </div>

        <div class="sub-block">
          <div class="section-head">
            <h3 class="section-title">🥬 冷蔵庫在庫へ追加（食品・調味料のみ）</h3>
            <span class="pill">${fridgeItems.filter((f) => f.enabled !== false).length}品</span>
          </div>
          <div class="fridge-items-wrap"></div>
          <button type="button" class="add-row-btn" data-add="fridge">＋ 食材を手動追加</button>
        </div>
      `;

      // 基本情報バインド
      card.querySelector('[data-field="date"]').addEventListener('change', (e) => { rcpt.date = e.target.value; });
      card.querySelector('[data-field="storeName"]').addEventListener('input', (e) => { rcpt.storeName = e.target.value; });
      card.querySelector('[data-field="fromAccountId"]').addEventListener('change', (e) => { rcpt.fromAccountId = e.target.value; });
      card.querySelector('[data-field="receiptTotal"]').addEventListener('change', (e) => {
        rcpt.receiptTotal = Math.max(0, Math.round(Number(e.target.value || 0)));
        renderReview();
      });

      // 家計簿行描画
      const kWrap = card.querySelector('.kakeibo-entries-wrap');
      entries.forEach((ent, eIdx) => {
        const row = document.createElement('div');
        row.className = 'entry-row' + (ent.needsReview ? ' flagged' : '') + (ent.enabled === false ? ' disabled' : '');
        const catOpts = KAKEIBO_CATEGORIES.map((c) =>
          `<option value="${c}" ${ent.category === c ? 'selected' : ''}>${c}</option>`
        ).join('');
        row.innerHTML = `
          <input type="checkbox" ${ent.enabled !== false ? 'checked' : ''} aria-label="登録ON/OFF" />
          <select class="inline-select">${catOpts}</select>
          <button type="button" class="mini-del-btn" aria-label="削除">✕</button>
          <input class="inline-input" type="number" inputmode="numeric" value="${Number(ent.amount || 0)}" placeholder="税込金額(円)" />
          ${ent.itemsSummary ? `<div class="entry-sub-note">内訳: ${escapeHtml(ent.itemsSummary)}</div>` : ''}
        `;
        row.querySelector('input[type="checkbox"]').addEventListener('change', (e) => {
          ent.enabled = e.target.checked;
          renderReview();
        });
        row.querySelector('select').addEventListener('change', (e) => {
          ent.category = e.target.value;
          ent.subCategory = '';
        });
        row.querySelector('input[type="number"]').addEventListener('change', (e) => {
          ent.amount = Math.round(Number(e.target.value || 0));
          renderReview();
        });
        row.querySelector('.mini-del-btn').addEventListener('click', () => {
          entries.splice(eIdx, 1);
          renderReview();
        });
        kWrap.appendChild(row);
      });

      card.querySelector('[data-add="kakeibo"]').addEventListener('click', () => {
        rcpt.kakeiboEntries.push({
          category: '食費',
          subCategory: '',
          amount: 0,
          itemsSummary: '',
          enabled: true,
          needsReview: false
        });
        renderReview();
      });

      // 冷蔵庫在庫行描画
      const fWrap = card.querySelector('.fridge-items-wrap');
      if (fridgeItems.length === 0) {
        fWrap.innerHTML = '<div class="card-desc" style="margin-top:6px;">食品・調味料の抽出なし</div>';
      } else {
        fridgeItems.forEach((fi, fIdx) => {
          const row = document.createElement('div');
          row.className = 'fridge-row';
          const fCatOpts = FRIDGE_CATEGORIES.map((c) =>
            `<option value="${c}" ${fi.category === c ? 'selected' : ''}>${c}</option>`
          ).join('');
          row.innerHTML = `
            <input type="checkbox" ${fi.enabled !== false ? 'checked' : ''} aria-label="在庫登録" />
            <input class="inline-input" type="text" value="${escapeHtml(fi.name || '')}" placeholder="食材名" />
            <button type="button" class="mini-del-btn" aria-label="削除">✕</button>
            <select class="inline-select">${fCatOpts}</select>
            <input class="inline-input qty-input" type="text" value="${escapeHtml(fi.quantity || '1')}" placeholder="数量（例: 1パック）" />
          `;
          row.querySelector('input[type="checkbox"]').addEventListener('change', (e) => {
            fi.enabled = e.target.checked;
            updateCommitSummary();
          });
          row.querySelectorAll('input[type="text"]')[0].addEventListener('input', (e) => { fi.name = e.target.value; });
          row.querySelector('select').addEventListener('change', (e) => { fi.category = e.target.value; });
          row.querySelectorAll('input[type="text"]')[1].addEventListener('input', (e) => { fi.quantity = e.target.value; });
          row.querySelector('.mini-del-btn').addEventListener('click', () => {
            fridgeItems.splice(fIdx, 1);
            renderReview();
          });
          fWrap.appendChild(row);
        });
      }

      card.querySelector('[data-add="fridge"]').addEventListener('click', () => {
        rcpt.fridgeItems.push({
          existingId: '',
          name: '',
          category: '野菜',
          quantity: '1',
          receiptText: '',
          isNew: true,
          enabled: true
        });
        renderReview();
      });

      container.appendChild(card);
    });

    renderTodoCandidates();
    updateCommitSummary();
  }

  function renderStepStatus(stepState) {
    const banner = document.getElementById('stepStatusBanner');
    const list = document.getElementById('stepStatusList');
    if (!stepState) {
      banner.hidden = true;
      return;
    }
    const steps = [
      { key: 'kakeibo', label: '① 家計簿明細' },
      { key: 'fridge', label: '② 冷蔵庫在庫' },
      { key: 'tasks', label: '③ Google ToDo完了' }
    ];
    const hasAnyProgress = steps.some((s) => stepState[s.key] && stepState[s.key].status !== 'pending');
    if (!hasAnyProgress) {
      banner.hidden = true;
      return;
    }
    banner.hidden = false;
    list.innerHTML = steps.map((s) => {
      const st = stepState[s.key] || { status: 'pending', count: 0, error: '' };
      if (st.status === 'done') return `<div>✅ ${s.label}：完了（${st.count}件・再実行時スキップ）</div>`;
      if (st.status === 'error') return `<div style="color:#DC2626;">❌ ${s.label}：失敗（${escapeHtml(st.error)}）</div>`;
      return `<div>⏳ ${s.label}：未実行</div>`;
    }).join('');
  }

  function renderTodoCandidates() {
    const batch = state.activeBatch;
    if (!batch || !batch.data) return;
    if (!Array.isArray(batch.data.matchedTasks)) batch.data.matchedTasks = [];
    const matched = batch.data.matchedTasks;
    const matchedIds = new Set(matched.map((m) => m.taskId));

    const listEl = document.getElementById('todoCandidatesList');
    listEl.innerHTML = '';
    if (matched.length === 0) {
      listEl.innerHTML = '<div class="card-desc">自動一致した未完了ToDoはありません</div>';
    } else {
      matched.forEach((mt) => {
        const label = document.createElement('label');
        label.className = 'todo-item';
        label.innerHTML = `
          <input type="checkbox" ${mt.checked !== false ? 'checked' : ''} />
          <div>
            <div class="todo-title">${escapeHtml(mt.title)}</div>
            ${mt.matchedReceiptItem ? `<div class="todo-match">レシート一致: ${escapeHtml(mt.matchedReceiptItem)}</div>` : ''}
          </div>
        `;
        label.querySelector('input').addEventListener('change', (e) => {
          mt.checked = e.target.checked;
          updateCommitSummary();
        });
        listEl.appendChild(label);
      });
    }

    const otherWrap = document.getElementById('otherOpenTasksList');
    const otherDetails = document.getElementById('otherOpenTasksDetails');
    const others = state.openTasks.filter((t) => !matchedIds.has(t.id));
    if (others.length === 0) {
      otherDetails.hidden = true;
    } else {
      otherDetails.hidden = false;
      otherWrap.innerHTML = '';
      others.forEach((ot) => {
        const label = document.createElement('label');
        label.className = 'todo-item';
        label.innerHTML = `
          <input type="checkbox" />
          <div class="todo-title">${escapeHtml(ot.title)}</div>
        `;
        label.querySelector('input').addEventListener('change', (e) => {
          if (e.target.checked) {
            batch.data.matchedTasks.push({
              taskId: ot.id,
              title: ot.title,
              matchedReceiptItem: '手動選択',
              checked: true
            });
            renderTodoCandidates();
            updateCommitSummary();
          }
        });
        otherWrap.appendChild(label);
      });
    }
  }

  function updateCommitSummary() {
    const batch = state.activeBatch;
    if (!batch || !batch.data) return;
    const receipts = Array.isArray(batch.data.receipts) ? batch.data.receipts : [];
    let kakeiboSum = 0;
    let fridgeCount = 0;
    receipts.forEach((r) => {
      (r.kakeiboEntries || []).forEach((e) => {
        if (e.enabled !== false) kakeiboSum += Math.round(Number(e.amount || 0));
      });
      (r.fridgeItems || []).forEach((f) => {
        if (f.enabled !== false && String(f.name || '').trim()) fridgeCount++;
      });
    });
    const todoCount = (batch.data.matchedTasks || []).filter((t) => t.checked !== false).length;
    document.getElementById('todoCheckedCount').textContent = `${todoCount}件選択`;
    document.getElementById('commitSummaryText').textContent =
      `家計簿 ¥${kakeiboSum.toLocaleString()} / 食材 ${fridgeCount}品 / ToDo完了 ${todoCount}件`;
  }

  // --- アクション ---
  async function handleFilesPicked(fileList) {
    const incoming = Array.from(fileList || []);
    if (incoming.length === 0) return;
    const remaining = MAX_IMAGES - state.selectedFiles.length;
    if (remaining <= 0) {
      showToast(`画像は最大${MAX_IMAGES}枚までです`);
      return;
    }
    const targetFiles = incoming.slice(0, remaining);
    setLoading(true, '画像を最適化しています...');
    try {
      for (const f of targetFiles) {
        const comp = await compressImage(f, 1024, 0.75);
        state.selectedFiles.push(comp);
      }
      renderSelectedPreviews();
      if (incoming.length > remaining) {
        showToast(`上限${MAX_IMAGES}枚のため先頭${remaining}枚を追加しました`);
      }
    } catch (err) {
      showToast(err.message);
    } finally {
      setLoading(false);
    }
  }

  async function handleAnalyze() {
    if (state.selectedFiles.length === 0) return;
    if (!state.config.passcode || !state.config.owner) {
      openSettingsModal();
      showToast('先に利用者（ゆうと／さや）と合言葉を設定してください');
      return;
    }
    const btn = document.getElementById('analyzeBtn');
    btn.disabled = true;
    setLoading(true, `AIが${state.selectedFiles.length}枚のレシートを一括解析中...`);
    try {
      const resp = await apiPost('analyzeReceiptsBatch', {
        images: state.selectedFiles.map((f) => ({
          name: f.name,
          mimeType: f.mimeType,
          base64: f.base64
        }))
      });
      state.selectedFiles = [];
      renderSelectedPreviews();
      await loadBatches(true);
      if (resp.batch) {
        openReviewView(resp.batch);
        showToast('解析完了！内容を確認して確定してください');
      }
    } catch (err) {
      showToast('解析エラー: ' + err.message);
    } finally {
      btn.disabled = false;
      setLoading(false);
    }
  }

  async function handleSaveDraft() {
    if (!state.activeBatch) return;
    setLoading(true, '編集内容を一時保存中...');
    try {
      await apiPost('updateReceiptBatch', {
        batchId: state.activeBatch.batchId,
        data: state.activeBatch.data
      });
      showToast('一時保存しました');
      await loadBatches(true);
    } catch (err) {
      showToast('保存失敗: ' + err.message);
    } finally {
      setLoading(false);
    }
  }

  let discardArmed = false;
  let discardArmTimer = null;

  async function handleDiscardBatch() {
    if (!state.activeBatch) return;
    const btn = document.getElementById('discardBatchBtn');
    if (!discardArmed) {
      discardArmed = true;
      if (btn) {
        btn.textContent = '⚠️ 本当に破棄？';
        btn.style.background = '#DC2626';
        btn.style.color = '#fff';
      }
      showToast('もう一度「本当に破棄？」を押すと削除されます');
      clearTimeout(discardArmTimer);
      discardArmTimer = setTimeout(() => {
        discardArmed = false;
        if (btn) {
          btn.textContent = '🗑️ 破棄';
          btn.style.background = '';
          btn.style.color = '';
        }
      }, 4000);
      return;
    }
    discardArmed = false;
    clearTimeout(discardArmTimer);
    if (btn) {
      btn.textContent = '🗑️ 破棄';
      btn.style.background = '';
      btn.style.color = '';
    }
    setLoading(true, '破棄しています...');
    try {
      await apiPost('deleteReceiptBatch', { batchId: state.activeBatch.batchId });
      showToast('確認待ちデータを破棄しました');
      showHomeView();
      await loadBatches(true);
    } catch (err) {
      showToast('破棄失敗: ' + err.message);
    } finally {
      setLoading(false);
    }
  }

  async function handleCommitBatch() {
    if (!state.activeBatch || state.isCommitting) return;
    state.isCommitting = true;
    const btn = document.getElementById('commitBatchBtn');
    btn.disabled = true;
    setLoading(true, '家計簿・冷蔵庫在庫・ToDoへ一括反映中...');
    try {
      const resp = await apiPost('commitReceiptBatch', {
        batchId: state.activeBatch.batchId,
        data: state.activeBatch.data
      });
      const result = resp.result || {};
      if (result.allOk || result.status === 'done') {
        const st = result.stepState || {};
        showToast(
          `反映完了！家計簿${st.kakeibo?.count || 0}件・在庫${st.fridge?.count || 0}品・ToDo${st.tasks?.count || 0}件`
        );
        showHomeView();
        await loadBatches(true);
      } else {
        state.activeBatch.status = result.status || 'partial';
        state.activeBatch.stepState = result.stepState;
        renderStepStatus(result.stepState);
        showToast('一部処理が失敗しました。もう一度ボタンを押すと失敗分のみ再実行します');
      }
    } catch (err) {
      showToast('確定エラー: ' + err.message);
    } finally {
      state.isCommitting = false;
      btn.disabled = false;
      setLoading(false);
    }
  }

  // --- 設定モーダル ---
  function openSettingsModal() {
    const ownerEl = document.getElementById('ownerSelect');
    if (ownerEl) ownerEl.value = state.config.owner || '';
    const urlEl = document.getElementById('apiUrlInput');
    if (urlEl) urlEl.value = state.config.apiUrl || DEFAULT_API_URL;
    const passEl = document.getElementById('passcodeInput');
    if (passEl) passEl.value = state.config.passcode || '';
    const modalEl = document.getElementById('settingsModal');
    if (modalEl) modalEl.hidden = false;
  }

  function closeSettingsModal() {
    document.getElementById('settingsModal').hidden = true;
  }

  function escapeHtml(s) {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // --- 初期化 ---
  function init() {
    setupBackButtonGuard();

    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }

    const fileInput = document.getElementById('receiptFileInput');
    const camInput = document.getElementById('receiptCameraInput');
    document.getElementById('pickPhotosBtn').addEventListener('click', () => {
      fileInput.value = '';
      fileInput.click();
    });
    document.getElementById('takePhotoBtn').addEventListener('click', () => {
      camInput.value = '';
      camInput.click();
    });
    fileInput.addEventListener('change', (e) => handleFilesPicked(e.target.files));
    camInput.addEventListener('change', (e) => handleFilesPicked(e.target.files));

    document.getElementById('clearSelectedBtn').addEventListener('click', () => {
      state.selectedFiles = [];
      renderSelectedPreviews();
    });
    document.getElementById('analyzeBtn').addEventListener('click', handleAnalyze);
    document.getElementById('refreshBtn').addEventListener('click', () => loadBatches(false));
    document.getElementById('backToHomeBtn').addEventListener('click', showHomeView);
    document.getElementById('openLatestPendingBtn').addEventListener('click', () => {
      if (state.batches[0]) openReviewView(state.batches[0]);
    });
    document.getElementById('saveDraftBtn').addEventListener('click', handleSaveDraft);
    document.getElementById('discardBatchBtn').addEventListener('click', handleDiscardBatch);
    document.getElementById('commitBatchBtn').addEventListener('click', handleCommitBatch);

    document.getElementById('openSettingsBtn').addEventListener('click', openSettingsModal);
    document.getElementById('closeSettingsBtn').addEventListener('click', closeSettingsModal);
    document.getElementById('saveSettingsBtn').addEventListener('click', async () => {
      const ownerVal = document.getElementById('ownerSelect').value;
      if (!ownerVal) {
        showToast('利用者（ゆうと／さや）を選択してください');
        return;
      }
      saveConfig({
        owner: ownerVal,
        apiUrl: document.getElementById('apiUrlInput').value,
        passcode: document.getElementById('passcodeInput').value
      });
      closeSettingsModal();
      await loadBatches(false);
    });

    loadBatches(false);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
