(() => {
  // Remove any previously saved API key from browser storage for cleanliness
  localStorage.removeItem('usdt_verifier_api_key');

  const API_BASE = '/checkout/api';

  const els = {
    healthBadges: document.getElementById('healthBadges'),
    heroPreviewAmount: document.getElementById('heroPreviewAmount'),
    heroPreviewUnit: document.getElementById('heroPreviewUnit'),
    fxPreview: document.getElementById('fxPreview'),
    networkSelector: document.getElementById('networkSelector'),
    selectedNetBadge: document.getElementById('selectedNetBadge'),
    selectedNetNote: document.getElementById('selectedNetNote'),
    liveRateLabel: document.getElementById('liveRateLabel'),
    currencySelect: document.getElementById('currencySelect'),
    amountInput: document.getElementById('amountInput'),
    amountPresets: document.getElementById('amountPresets'),
    orderIdInput: document.getElementById('orderIdInput'),
    returnUrlInput: document.getElementById('returnUrlInput'),
    createBtn: document.getElementById('createBtn'),
    createError: document.getElementById('createError'),

    emptyCheckout: document.getElementById('emptyCheckout'),
    activeCheckout: document.getElementById('activeCheckout'),
    invStatusPill: document.getElementById('invStatusPill'),
    invNetworkBadge: document.getElementById('invNetworkBadge'),
    invTimer: document.getElementById('invTimer'),
    invNetworkName: document.getElementById('invNetworkName'),
    invAddress: document.getElementById('invAddress'),
    copyAddressBtn: document.getElementById('copyAddressBtn'),
    invExactAmount: document.getElementById('invExactAmount'),
    copyAmountBtn: document.getElementById('copyAmountBtn'),
    invFiatMeta: document.getElementById('invFiatMeta'),
    invQr: document.getElementById('invQr'),
    invProgressLabel: document.getElementById('invProgressLabel'),
    invConfirmations: document.getElementById('invConfirmations'),
    invProgressBar: document.getElementById('invProgressBar'),
    invIdLabel: document.getElementById('invIdLabel'),
    invTxRow: document.getElementById('invTxRow'),
    invTxLink: document.getElementById('invTxLink'),
    openHostedBtn: document.getElementById('openHostedBtn'),
    txHashInput: document.getElementById('txHashInput'),
    verifyTxBtn: document.getElementById('verifyTxBtn'),
    verifyMessage: document.getElementById('verifyMessage'),
    cancelInvBtn: document.getElementById('cancelInvBtn'),

    linkTitleInput: document.getElementById('linkTitleInput'),
    linkSlugInput: document.getElementById('linkSlugInput'),
    linkCurrencySelect: document.getElementById('linkCurrencySelect'),
    linkAmountInput: document.getElementById('linkAmountInput'),
    linkReturnInput: document.getElementById('linkReturnInput'),
    linkDeliveryTypeSelect: document.getElementById('linkDeliveryTypeSelect'),
    linkDeliveryLabelInput: document.getElementById('linkDeliveryLabelInput'),
    linkDeliveryContentInput: document.getElementById('linkDeliveryContentInput'),
    linkKeysInput: document.getElementById('linkKeysInput'),
    createLinkBtn: document.getElementById('createLinkBtn'),
    linkMessage: document.getElementById('linkMessage'),
    linksBody: document.getElementById('linksBody'),
    keyDrawer: document.getElementById('keyDrawer'),
    keyDrawerTitle: document.getElementById('keyDrawerTitle'),
    closeKeyDrawerBtn: document.getElementById('closeKeyDrawerBtn'),
    restockKeysInput: document.getElementById('restockKeysInput'),
    restockKeysBtn: document.getElementById('restockKeysBtn'),
    keyDrawerStats: document.getElementById('keyDrawerStats'),
    keyDrawerList: document.getElementById('keyDrawerList'),

    invoicesBody: document.getElementById('invoicesBody'),
    unmatchedBody: document.getElementById('unmatchedBody'),
    refreshBtn: document.getElementById('refreshBtn'),
    logoutBtn: document.getElementById('logoutBtn'),
    authModal: document.getElementById('authModal'),
    authForm: document.getElementById('authForm'),
    authKeyInput: document.getElementById('authKeyInput'),
    authSubmitBtn: document.getElementById('authSubmitBtn'),
    authError: document.getElementById('authError'),
    toast: document.getElementById('toast'),
  };

  let selectedNetwork = 'BEP20';
  let activeInvoice = null;
  let activeKeySlug = null;
  let fxRates = null;
  const qrCache = new Map();
  let pollTimer = null;
  let countdownTimer = null;
  let toastTimer = null;

  const NETWORK_META = {
    BEP20: { name: 'BNB Smart Chain (BEP-20)', badge: 'Low fee', note: '~$0.01–$0.05 gas · 15 confirms' },
    APTOS: { name: 'Aptos Mainnet (USDt)', badge: 'Instant', note: '~$0.001 gas · 1 confirm (BFT)' },
    TRC20: { name: 'Tron (TRC-20)', badge: 'Popular', note: '19 confirms · Official USDT' },
    ERC20: { name: 'Ethereum (ERC-20)', badge: 'Mainnet', note: 'Higher gas · 12 confirms' },
  };

  const CURRENCY_PRESETS = {
    USDT: ['0.10', '1.00', '5.00', '10.00'],
    INR: ['100', '500', '1000', '5000'],
    USD: ['1', '5', '10', '25'],
    EUR: ['1', '5', '10', '25'],
    GBP: ['1', '5', '10', '25'],
    AED: ['10', '50', '100', '500'],
    CAD: ['5', '10', '25', '50'],
    AUD: ['5', '10', '25', '50'],
    SGD: ['5', '10', '25', '50'],
    JPY: ['500', '1000', '5000', '10000'],
  };

  const CURRENCY_SYMBOLS = { INR: '₹', USD: '$', EUR: '€', GBP: '£', JPY: '¥' };

  function showToast(text) {
    els.toast.textContent = text;
    els.toast.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => els.toast.classList.add('hidden'), 1800);
  }

  function setStatus(el, msg, type = 'info') {
    if (!msg) {
      el.classList.add('hidden');
      el.textContent = '';
      return;
    }
    el.className = `status-line ${type}`;
    el.textContent = msg;
  }

  function statusBadgeClass(status) {
    if (status === 'paid' || status === 'paid_late') return 'save-badge';
    if (status === 'confirming') return 'save-badge badge-confirming';
    if (status === 'pending') return 'save-badge badge-pending';
    return 'save-badge badge-closed';
  }

  let authLocked = false;

  function showAuthModal(msg = '') {
    authLocked = true;
    els.authModal.classList.remove('hidden');
    if (msg) setStatus(els.authError, msg, 'error');
    else setStatus(els.authError, '');
    setTimeout(() => els.authKeyInput.focus(), 50);
  }

  function hideAuthModal(showLogout = true) {
    authLocked = false;
    els.authModal.classList.add('hidden');
    els.authKeyInput.value = '';
    setStatus(els.authError, '');
    if (showLogout && els.logoutBtn) els.logoutBtn.classList.remove('hidden');
  }

  async function apiFetch(path, options = {}) {
    const res = await fetch(`${API_BASE}${path}`, {
      ...options,
      credentials: 'same-origin',
      headers: {
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        ...(options.headers || {}),
      },
    });
    const contentType = res.headers.get('content-type') || '';
    const data = contentType.includes('application/json') ? await res.json() : await res.text();
    if (res.status === 401) {
      showAuthModal();
      const errMsg = typeof data === 'object' && data?.message ? data.message : 'Sign in required.';
      throw new Error(errMsg);
    }
    if (!res.ok) {
      const errMsg = typeof data === 'object' && data?.message ? data.message : `HTTP ${res.status}`;
      throw new Error(errMsg);
    }
    return data;
  }

  function updateNetworkSummary() {
    const meta = NETWORK_META[selectedNetwork] || NETWORK_META.BEP20;
    els.selectedNetBadge.textContent = meta.badge;
    els.selectedNetNote.textContent = meta.note;
  }

  function renderPresetsForCurrency(curr) {
    const values = CURRENCY_PRESETS[curr] || ['1', '5', '10', '25'];
    els.amountPresets.replaceChildren();
    for (const val of values) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'chip';
      btn.dataset.amount = val;
      btn.textContent = `${CURRENCY_SYMBOLS[curr] || ''}${val}`;
      btn.addEventListener('click', () => {
        els.amountInput.value = val;
        updateHeroAndFx();
      });
      els.amountPresets.appendChild(btn);
    }
  }

  function updateHeroAndFx() {
    const curr = els.currencySelect.value;
    const amt = Number(els.amountInput.value);
    if (!Number.isFinite(amt) || amt <= 0) {
      els.heroPreviewAmount.textContent = '0.00';
      els.heroPreviewUnit.innerHTML = 'USDT<br />base price';
      return;
    }

    if (curr === 'USDT') {
      els.heroPreviewAmount.textContent = amt.toFixed(2);
      els.heroPreviewUnit.innerHTML = 'USDT<br />base price';
      els.liveRateLabel.textContent = '1:1 USDT';
      els.fxPreview.textContent = 'Direct USDT pricing. A tiny unique tag (e.g. +0.0001) is added at creation so every order matches accurately.';
      return;
    }

    const rate = fxRates?.rates?.[curr];
    if (!rate) {
      els.heroPreviewAmount.textContent = amt.toFixed(curr === 'JPY' ? 0 : 2);
      els.heroPreviewUnit.innerHTML = `${curr}<br />auto-convert`;
      els.liveRateLabel.textContent = `Fetching ${curr}`;
      els.fxPreview.textContent = `Loading live ${curr} → USDT rate…`;
      return;
    }

    const markup = Number(fxRates.markupPercent || 0);
    const approx = Math.max(0.01, (amt / rate) * (1 + markup / 100));
    els.heroPreviewAmount.textContent = approx.toFixed(2);
    els.heroPreviewUnit.innerHTML = `USDT<br />from ${CURRENCY_SYMBOLS[curr] || ''}${amt} ${curr}`;
    els.liveRateLabel.textContent = `1 USDT = ${rate} ${curr}`;
    els.fxPreview.textContent = `Rate locked on creation: ${amt} ${curr} → ≈ ${approx.toFixed(2)} USDT${markup > 0 ? ` (+${markup}% buffer)` : ''} via ${fxRates.source}.`;
  }

  async function refreshRates() {
    try {
      fxRates = await apiFetch('/rates');
      updateHeroAndFx();
    } catch {
      // Non-fatal in preview
    }
  }

  async function refreshHealth() {
    try {
      const res = await fetch('/health');
      const data = await res.json();
      els.healthBadges.replaceChildren();
      for (const net of data.networks || []) {
        const pill = document.createElement('span');
        pill.className = `net-pill ${net.healthy ? 'ok' : 'err'}`;
        const dot = document.createElement('span');
        dot.className = 'dot';
        pill.append(dot, document.createTextNode(net.network));
        els.healthBadges.appendChild(pill);
      }
      if (!data.networks?.length) {
        const empty = document.createElement('span');
        empty.className = 'net-pill';
        empty.textContent = 'No wallets';
        els.healthBadges.appendChild(empty);
      }
    } catch {
      els.healthBadges.innerHTML = '<span class="net-pill err"><span class="dot"></span>Offline</span>';
    }
  }

  async function loadQrForInvoice(invoiceId) {
    if (qrCache.has(invoiceId)) {
      els.invQr.src = qrCache.get(invoiceId);
      return;
    }
    try {
      const svg = await apiFetch(`/invoices/${encodeURIComponent(invoiceId)}/qr`);
      const dataUri = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
      qrCache.set(invoiceId, dataUri);
      if (activeInvoice?.id === invoiceId) els.invQr.src = dataUri;
    } catch {
      els.invQr.removeAttribute('src');
    }
  }

  function updateTimer() {
    if (!activeInvoice) return;
    if (activeInvoice.status !== 'pending') {
      els.invTimer.textContent = activeInvoice.status === 'paid' || activeInvoice.status === 'paid_late'
        ? 'Verified'
        : activeInvoice.status.charAt(0).toUpperCase() + activeInvoice.status.slice(1);
      return;
    }
    const leftMs = Date.parse(activeInvoice.expiresAt) - Date.now();
    if (leftMs <= 0) {
      els.invTimer.textContent = '00:00';
      return;
    }
    const sec = Math.floor(leftMs / 1000);
    els.invTimer.textContent = `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;
  }

  function renderActiveInvoice(inv) {
    activeInvoice = inv;
    if (!inv) {
      els.emptyCheckout.classList.remove('hidden');
      els.activeCheckout.classList.add('hidden');
      return;
    }

    els.emptyCheckout.classList.add('hidden');
    els.activeCheckout.classList.remove('hidden');

    els.invStatusPill.className = statusBadgeClass(inv.status);
    els.invStatusPill.textContent = inv.status === 'paid_late' ? 'Paid late' : inv.status.charAt(0).toUpperCase() + inv.status.slice(1);
    els.invNetworkBadge.textContent = inv.network;
    els.invNetworkName.textContent = NETWORK_META[inv.network]?.name || inv.network;
    els.invExactAmount.textContent = `${inv.expectedAmount} USDT`;
    els.invAddress.textContent = inv.recipientAddress;
    els.invFiatMeta.textContent = inv.fiatCurrency && inv.fiatAmount
      ? `${inv.fiatAmount} ${inv.fiatCurrency} (@ ${inv.exchangeRate})`
      : 'Direct USDT';
    els.invIdLabel.textContent = inv.externalOrderId ? `${inv.externalOrderId} · ${inv.id}` : inv.id;

    const req = inv.requiredConfirmations || 1;
    const conf = inv.confirmations || 0;
    const pct = inv.status === 'paid' || inv.status === 'paid_late'
      ? 100
      : inv.status === 'confirming'
        ? Math.max(18, Math.min(95, Math.round((conf / req) * 100)))
        : inv.status === 'pending'
          ? 6
          : 0;

    els.invProgressBar.style.width = `${pct}%`;
    els.invConfirmations.textContent = `${conf} / ${req}`;

    if (inv.status === 'pending') els.invProgressLabel.textContent = 'Waiting for incoming USDT transfer…';
    else if (inv.status === 'confirming') els.invProgressLabel.textContent = 'Payment detected — waiting for confirmations…';
    else if (inv.status === 'paid') els.invProgressLabel.textContent = 'Payment verified on-chain';
    else if (inv.status === 'paid_late') els.invProgressLabel.textContent = 'Late payment received & verified';
    else if (inv.status === 'expired') els.invProgressLabel.textContent = 'Invoice expired';
    else els.invProgressLabel.textContent = 'Invoice cancelled';

    if (inv.txHash && inv.explorerUrl) {
      els.invTxRow.classList.remove('hidden');
      els.invTxLink.href = inv.explorerUrl;
      els.invTxLink.textContent = `${inv.txHash.slice(0, 10)}…${inv.txHash.slice(-8)} ↗`;
    } else {
      els.invTxRow.classList.add('hidden');
    }

    els.cancelInvBtn.classList.toggle('hidden', inv.status !== 'pending');
    els.openHostedBtn.href = `/pay/${encodeURIComponent(inv.id)}`;
    loadQrForInvoice(inv.id);
    updateTimer();
  }

  function renderInvoicesList(invoices) {
    els.invoicesBody.replaceChildren();
    if (!invoices.length) {
      els.invoicesBody.innerHTML = '<tr><td colspan="7" class="empty-cell">No invoices yet. Create one above.</td></tr>';
      return;
    }

    for (const inv of invoices) {
      const tr = document.createElement('tr');
      tr.className = `clickable ${activeInvoice?.id === inv.id ? 'selected' : ''}`;
      tr.addEventListener('click', () => {
        setStatus(els.verifyMessage, '');
        renderActiveInvoice(inv);
        renderInvoicesList(invoices);
      });

      const tdStatus = document.createElement('td');
      const pill = document.createElement('span');
      pill.className = statusBadgeClass(inv.status);
      pill.textContent = inv.status.replace('_', ' ');
      tdStatus.appendChild(pill);

      const tdNet = document.createElement('td');
      tdNet.textContent = inv.network;

      const tdAmt = document.createElement('td');
      tdAmt.textContent = `${inv.expectedAmount} USDT`;

      const tdFiat = document.createElement('td');
      tdFiat.textContent = inv.fiatCurrency && inv.fiatAmount ? `${inv.fiatAmount} ${inv.fiatCurrency}` : '—';

      const tdOrder = document.createElement('td');
      tdOrder.textContent = inv.externalOrderId || '—';

      const tdConf = document.createElement('td');
      tdConf.textContent = `${inv.confirmations} / ${inv.requiredConfirmations}`;

      const tdTime = document.createElement('td');
      tdTime.textContent = new Date(inv.createdAt).toLocaleTimeString();

      tr.append(tdStatus, tdNet, tdAmt, tdFiat, tdOrder, tdConf, tdTime);
      els.invoicesBody.appendChild(tr);
    }
  }

  function renderUnmatched(transfers) {
    els.unmatchedBody.replaceChildren();
    if (!transfers.length) {
      els.unmatchedBody.innerHTML = '<tr><td colspan="5" class="empty-cell">No unmatched transfers.</td></tr>';
      return;
    }

    for (const tx of transfers) {
      const tr = document.createElement('tr');
      const tdNet = document.createElement('td');
      tdNet.textContent = tx.network;
      const tdAmt = document.createElement('td');
      tdAmt.textContent = `${tx.amount || tx.amountRaw} USDT`;
      const tdFrom = document.createElement('td');
      tdFrom.textContent = tx.fromAddress ? `${tx.fromAddress.slice(0, 8)}…${tx.fromAddress.slice(-6)}` : '—';
      const tdConf = document.createElement('td');
      tdConf.textContent = tx.confirmed ? 'Yes' : 'Pending';
      const tdExp = document.createElement('td');
      if (tx.explorerUrl) {
        const a = document.createElement('a');
        a.href = tx.explorerUrl;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = 'View ↗';
        tdExp.appendChild(a);
      } else {
        tdExp.textContent = '—';
      }
      tr.append(tdNet, tdAmt, tdFrom, tdConf, tdExp);
      els.unmatchedBody.appendChild(tr);
    }
  }

  async function openKeyDrawer(slug) {
    activeKeySlug = slug;
    els.keyDrawerTitle.textContent = `License keys · /buy/${slug}`;
    els.keyDrawer.classList.remove('hidden');
    try {
      const data = await apiFetch(`/links/${encodeURIComponent(slug)}/keys`);
      els.keyDrawerStats.textContent = `${data.available} available · ${data.used} delivered · ${data.total} total`;
      els.keyDrawerList.replaceChildren();
      if (!data.keys.length) {
        const empty = document.createElement('div');
        empty.className = 'hint';
        empty.textContent = 'No keys added yet. Paste one key per line above.';
        els.keyDrawerList.appendChild(empty);
        return;
      }
      for (const k of data.keys) {
        const item = document.createElement('div');
        item.className = 'key-item';
        const codeEl = document.createElement('code');
        codeEl.textContent = k.code;
        const badge = document.createElement('span');
        badge.className = k.used ? 'save-badge badge-closed' : 'save-badge';
        badge.textContent = k.used ? `Used (${k.invoiceId.slice(0, 10)})` : 'Available';
        item.append(codeEl, badge);
        els.keyDrawerList.appendChild(item);
      }
    } catch (err) {
      els.keyDrawerStats.textContent = err.message;
    }
  }

  function renderLinksList(links) {
    els.linksBody.replaceChildren();
    if (!links.length) {
      els.linksBody.innerHTML = '<tr><td colspan="7" class="empty-cell">No shareable links yet. Create one above!</td></tr>';
      return;
    }

    for (const link of links) {
      const tr = document.createElement('tr');

      const tdStatus = document.createElement('td');
      const badge = document.createElement('span');
      badge.className = link.active ? 'save-badge' : 'save-badge badge-closed';
      badge.textContent = link.active ? 'Active' : 'Paused';
      tdStatus.appendChild(badge);

      const tdTitle = document.createElement('td');
      tdTitle.textContent = link.title;

      const tdPrice = document.createElement('td');
      tdPrice.textContent = `${link.amount} ${link.currency}`;

      const tdDelivery = document.createElement('td');
      if (link.deliveryType === 'keys') {
        const pill = document.createElement('span');
        pill.className = link.availableKeys > 0 ? 'save-badge' : 'save-badge badge-pending';
        pill.textContent = `Keys · ${link.availableKeys}/${link.totalKeys}`;
        tdDelivery.appendChild(pill);
      } else if (link.deliveryType === 'content') {
        const pill = document.createElement('span');
        pill.className = 'save-badge badge-confirming';
        pill.textContent = 'Link / text';
        tdDelivery.appendChild(pill);
      } else {
        tdDelivery.textContent = '—';
      }

      const tdUrl = document.createElement('td');
      const urlLink = document.createElement('a');
      urlLink.href = link.buyUrl;
      urlLink.target = '_blank';
      urlLink.rel = 'noopener noreferrer';
      urlLink.textContent = `/buy/${link.slug} ↗`;
      tdUrl.appendChild(urlLink);

      const tdPaid = document.createElement('td');
      tdPaid.textContent = `${link.paidInvoices} / ${link.totalInvoices}`;

      const tdAct = document.createElement('td');
      const row = document.createElement('div');
      row.className = 'action-row';

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'inline-action';
      copyBtn.textContent = 'Copy';
      copyBtn.addEventListener('click', async () => {
        await navigator.clipboard.writeText(link.buyUrl);
        showToast(`Copied /buy/${link.slug}`);
      });

      row.append(copyBtn);

      if (link.deliveryType === 'keys') {
        const keysBtn = document.createElement('button');
        keysBtn.type = 'button';
        keysBtn.className = 'inline-action';
        keysBtn.textContent = 'Keys';
        keysBtn.addEventListener('click', () => openKeyDrawer(link.slug));
        row.append(keysBtn);
      }

      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = 'inline-action';
      toggleBtn.textContent = link.active ? 'Pause' : 'Resume';
      toggleBtn.addEventListener('click', async () => {
        await apiFetch(`/links/${encodeURIComponent(link.slug)}`, {
          method: 'PATCH',
          body: JSON.stringify({ active: !link.active }),
        });
        await refreshAll();
      });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'text-danger';
      delBtn.textContent = 'Delete';
      delBtn.addEventListener('click', async () => {
        await apiFetch(`/links/${encodeURIComponent(link.slug)}`, { method: 'DELETE' });
        if (activeKeySlug === link.slug) {
          activeKeySlug = null;
          els.keyDrawer.classList.add('hidden');
        }
        await refreshAll();
        showToast('Link deleted');
      });

      row.append(toggleBtn, delBtn);
      tdAct.appendChild(row);

      tr.append(tdStatus, tdTitle, tdPrice, tdDelivery, tdUrl, tdPaid, tdAct);
      els.linksBody.appendChild(tr);
    }
  }

  async function refreshAll() {
    try {
      const [invData, unmatchedData, linksData] = await Promise.all([
        apiFetch('/invoices?limit=20'),
        apiFetch('/transfers/unmatched?limit=20'),
        apiFetch('/links'),
      ]);
      const list = invData.invoices || [];
      if (activeInvoice) {
        const fresh = list.find((i) => i.id === activeInvoice.id);
        if (fresh) renderActiveInvoice(fresh);
      } else if (list.length > 0) {
        const pick = list.find((i) => i.status === 'pending' || i.status === 'confirming') || list[0];
        renderActiveInvoice(pick);
      }
      renderInvoicesList(list);
      renderUnmatched(unmatchedData.transfers || []);
      renderLinksList(linksData.links || []);
    } catch (err) {
      setStatus(els.createError, err.message, 'error');
    }
  }

  async function initNetworks() {
    try {
      const data = await apiFetch('/networks');
      const enabled = new Set((data.networks || []).map((n) => n.network));
      for (const btn of els.networkSelector.querySelectorAll('.net-btn')) {
        btn.disabled = !enabled.has(btn.dataset.network);
      }
    } catch (err) {
      setStatus(els.createError, err.message, 'error');
    }
  }

  els.networkSelector.addEventListener('click', (e) => {
    const btn = e.target.closest('.net-btn');
    if (!btn || btn.disabled) return;
    selectedNetwork = btn.dataset.network;
    for (const b of els.networkSelector.querySelectorAll('.net-btn')) {
      b.classList.toggle('active', b === btn);
    }
    updateNetworkSummary();
  });

  els.currencySelect.addEventListener('change', () => {
    const curr = els.currencySelect.value;
    renderPresetsForCurrency(curr);
    els.amountInput.value = (CURRENCY_PRESETS[curr] || ['1'])[1] || '1';
    updateHeroAndFx();
  });

  els.amountInput.addEventListener('input', updateHeroAndFx);

  for (const chip of document.querySelectorAll('.chip')) {
    chip.addEventListener('click', () => {
      els.amountInput.value = chip.dataset.amount;
      updateHeroAndFx();
    });
  }

  els.linkTitleInput.addEventListener('input', () => {
    if (!els.linkSlugInput.dataset.touched) {
      els.linkSlugInput.value = els.linkTitleInput.value
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 48);
    }
  });
  els.linkSlugInput.addEventListener('input', () => {
    els.linkSlugInput.dataset.touched = '1';
  });

  els.linkDeliveryTypeSelect.addEventListener('change', () => {
    const mode = els.linkDeliveryTypeSelect.value;
    els.linkDeliveryLabelInput.classList.toggle('hidden', mode === 'none');
    els.linkDeliveryContentInput.classList.toggle('hidden', mode !== 'content');
    els.linkKeysInput.classList.toggle('hidden', mode !== 'keys');
  });

  els.closeKeyDrawerBtn.addEventListener('click', () => {
    activeKeySlug = null;
    els.keyDrawer.classList.add('hidden');
  });

  els.restockKeysBtn.addEventListener('click', async () => {
    if (!activeKeySlug) return;
    const raw = els.restockKeysInput.value.trim();
    if (!raw) return;
    els.restockKeysBtn.disabled = true;
    try {
      const res = await apiFetch(`/links/${encodeURIComponent(activeKeySlug)}/keys`, {
        method: 'POST',
        body: JSON.stringify({ keys: raw }),
      });
      els.restockKeysInput.value = '';
      showToast(`Added ${res.added} key(s)`);
      await Promise.all([openKeyDrawer(activeKeySlug), refreshAll()]);
    } catch (err) {
      els.keyDrawerStats.textContent = err.message;
    } finally {
      els.restockKeysBtn.disabled = false;
    }
  });

  els.createLinkBtn.addEventListener('click', async () => {
    setStatus(els.linkMessage, '');
    const title = els.linkTitleInput.value.trim();
    const slug = els.linkSlugInput.value.trim().toLowerCase();
    const currency = els.linkCurrencySelect.value;
    const amount = els.linkAmountInput.value.trim();
    const returnUrl = els.linkReturnInput.value.trim();
    const deliveryType = els.linkDeliveryTypeSelect.value;
    const deliveryLabel = els.linkDeliveryLabelInput.value.trim();
    const deliveryContent = els.linkDeliveryContentInput.value.trim();
    const keys = els.linkKeysInput.value.trim();
    if (!title || !slug || !amount) {
      setStatus(els.linkMessage, 'Enter title, slug, and amount.', 'error');
      return;
    }
    els.createLinkBtn.disabled = true;
    try {
      const payload = { title, slug, currency, amount, deliveryType };
      if (returnUrl) payload.returnUrl = returnUrl;
      if (deliveryLabel) payload.deliveryLabel = deliveryLabel;
      if (deliveryType === 'content' && deliveryContent) payload.deliveryContent = deliveryContent;
      if (deliveryType === 'keys' && keys) payload.keys = keys;
      const data = await apiFetch('/links', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      els.linkTitleInput.value = '';
      els.linkSlugInput.value = '';
      delete els.linkSlugInput.dataset.touched;
      els.linkAmountInput.value = '';
      els.linkReturnInput.value = '';
      els.linkDeliveryTypeSelect.value = 'none';
      els.linkDeliveryLabelInput.value = '';
      els.linkDeliveryContentInput.value = '';
      els.linkKeysInput.value = '';
      els.linkDeliveryLabelInput.classList.add('hidden');
      els.linkDeliveryContentInput.classList.add('hidden');
      els.linkKeysInput.classList.add('hidden');
      setStatus(els.linkMessage, `Created shareable link: ${data.link.buyUrl}`, 'ok');
      await refreshAll();
    } catch (err) {
      setStatus(els.linkMessage, err.message, 'error');
    } finally {
      els.createLinkBtn.disabled = false;
    }
  });

  els.createBtn.addEventListener('click', async () => {
    setStatus(els.createError, '');
    const amount = els.amountInput.value.trim();
    const currency = els.currencySelect.value;
    const externalOrderId = els.orderIdInput.value.trim();
    const returnUrl = els.returnUrlInput.value.trim();
    els.createBtn.disabled = true;
    try {
      const payload = { network: selectedNetwork, amount, currency };
      if (externalOrderId) payload.externalOrderId = externalOrderId;
      if (returnUrl) payload.returnUrl = returnUrl;
      const data = await apiFetch('/invoices', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      els.orderIdInput.value = '';
      setStatus(els.verifyMessage, '');
      renderActiveInvoice(data.invoice);
      await refreshAll();
      showToast('Invoice created');
    } catch (err) {
      setStatus(els.createError, err.message, 'error');
    } finally {
      els.createBtn.disabled = false;
    }
  });

  els.copyAmountBtn.addEventListener('click', async () => {
    if (!activeInvoice) return;
    await navigator.clipboard.writeText(activeInvoice.expectedAmount);
    showToast(`Copied ${activeInvoice.expectedAmount}`);
  });

  els.copyAddressBtn.addEventListener('click', async () => {
    if (!activeInvoice) return;
    await navigator.clipboard.writeText(activeInvoice.recipientAddress);
    showToast('Copied wallet address');
  });

  els.verifyTxBtn.addEventListener('click', async () => {
    if (!activeInvoice) return;
    const txHash = els.txHashInput.value.trim();
    if (!txHash) {
      setStatus(els.verifyMessage, 'Paste a transaction hash first.', 'error');
      return;
    }
    els.verifyTxBtn.disabled = true;
    setStatus(els.verifyMessage, 'Checking blockchain…', 'info');
    try {
      const res = await apiFetch(`/invoices/${encodeURIComponent(activeInvoice.id)}/verify`, {
        method: 'POST',
        body: JSON.stringify({ txHash }),
      });
      renderActiveInvoice(res.invoice);
      await refreshAll();
      setStatus(
        els.verifyMessage,
        res.verified ? `Verified · Status: ${res.invoice.status}` : res.reason || 'Transfer did not match.',
        res.verified ? 'ok' : 'error'
      );
    } catch (err) {
      setStatus(els.verifyMessage, err.message, 'error');
    } finally {
      els.verifyTxBtn.disabled = false;
    }
  });

  els.cancelInvBtn.addEventListener('click', async () => {
    if (!activeInvoice) return;
    try {
      const res = await apiFetch(`/invoices/${encodeURIComponent(activeInvoice.id)}/cancel`, {
        method: 'POST',
      });
      renderActiveInvoice(res.invoice);
      await refreshAll();
      showToast('Invoice cancelled');
    } catch (err) {
      setStatus(els.verifyMessage, err.message, 'error');
    }
  });

  els.refreshBtn.addEventListener('click', async () => {
    await refreshHealth();
    await Promise.all([refreshAll(), refreshRates()]);
  });

  // Boot — connects automatically via local server bridge (no API key box needed)
  updateNetworkSummary();
  updateHeroAndFx();
  refreshHealth();
  Promise.all([initNetworks(), refreshAll(), refreshRates()]);

  els.authForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const apiKey = els.authKeyInput.value.trim();
    if (!apiKey) return;
    els.authSubmitBtn.disabled = true;
    setStatus(els.authError, '');
    try {
      const res = await fetch('/checkout/auth', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ apiKey }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message || 'Invalid API key.');
      hideAuthModal(true);
      setStatus(els.createError, '');
      await Promise.all([initNetworks(), refreshAll(), refreshRates()]);
      showToast('Unlocked Merchant Studio');
    } catch (err) {
      setStatus(els.authError, err.message, 'error');
    } finally {
      els.authSubmitBtn.disabled = false;
    }
  });

  if (els.logoutBtn) {
    els.logoutBtn.addEventListener('click', async () => {
      await fetch('/checkout/logout', { method: 'POST', credentials: 'same-origin' }).catch(() => {});
      els.logoutBtn.classList.add('hidden');
      showAuthModal();
    });
  }

  pollTimer = setInterval(() => {
    if (authLocked) return;
    refreshHealth();
    refreshAll();
  }, 4000);

  countdownTimer = setInterval(updateTimer, 1000);

  window.addEventListener('beforeunload', () => {
    clearInterval(pollTimer);
    clearInterval(countdownTimer);
  });
})();
