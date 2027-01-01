(() => {
  const parts = window.location.pathname.split('/').filter(Boolean);
  const invoiceId = parts[parts.length - 1] || '';

  const els = {
    backLink: document.getElementById('backLink'),
    subLabel: document.getElementById('subLabel'),
    heroAmount: document.getElementById('heroAmount'),
    summaryDesc: document.getElementById('summaryDesc'),
    itemTitle: document.getElementById('itemTitle'),
    itemMeta: document.getElementById('itemMeta'),
    itemAmt: document.getElementById('itemAmt'),
    networkBadge: document.getElementById('networkBadge'),
    networkFeeText: document.getElementById('networkFeeText'),
    timerBox: document.getElementById('timerBox'),
    baseAmountRow: document.getElementById('baseAmountRow'),
    tagAmountRow: document.getElementById('tagAmountRow'),
    confRow: document.getElementById('confRow'),
    totalDueRow: document.getElementById('totalDueRow'),
    invoiceIdText: document.getElementById('invoiceIdText'),

    payView: document.getElementById('payView'),
    paidView: document.getElementById('paidView'),
    closedView: document.getElementById('closedView'),

    netLabel: document.getElementById('netLabel'),
    netCodeText: document.getElementById('netCodeText'),
    walletAddress: document.getElementById('walletAddress'),
    copyAddrBtn: document.getElementById('copyAddrBtn'),
    exactAmount: document.getElementById('exactAmount'),
    copyAmountBtn: document.getElementById('copyAmountBtn'),
    qrImg: document.getElementById('qrImg'),

    statusDot: document.getElementById('statusDot'),
    statusTitle: document.getElementById('statusTitle'),
    confCount: document.getElementById('confCount'),
    progressBar: document.getElementById('progressBar'),
    statusHint: document.getElementById('statusHint'),
    txRow: document.getElementById('txRow'),
    txLink: document.getElementById('txLink'),

    walletPayBtn: document.getElementById('walletPayBtn'),
    walletBtnLabel: document.getElementById('walletBtnLabel'),
    walletMsg: document.getElementById('walletMsg'),

    toggleManualBtn: document.getElementById('toggleManualBtn'),
    manualPanel: document.getElementById('manualPanel'),
    txInput: document.getElementById('txInput'),
    verifyBtn: document.getElementById('verifyBtn'),
    verifyMsg: document.getElementById('verifyMsg'),

    paidTitle: document.getElementById('paidTitle'),
    paidAmountText: document.getElementById('paidAmountText'),
    paidStatusBadge: document.getElementById('paidStatusBadge'),
    paidNetVal: document.getElementById('paidNetVal'),
    paidExplorerLink: document.getElementById('paidExplorerLink'),
    deliveryCard: document.getElementById('deliveryCard'),
    deliveryLabel: document.getElementById('deliveryLabel'),
    deliveryContentWrap: document.getElementById('deliveryContentWrap'),
    deliveryCode: document.getElementById('deliveryCode'),
    copyDeliveryBtn: document.getElementById('copyDeliveryBtn'),
    deliveryOpenLink: document.getElementById('deliveryOpenLink'),
    deliveryInstructions: document.getElementById('deliveryInstructions'),
    redirectBox: document.getElementById('redirectBox'),
    redirectText: document.getElementById('redirectText'),
    redirectNowBtn: document.getElementById('redirectNowBtn'),

    closedTitle: document.getElementById('closedTitle'),
    closedSub: document.getElementById('closedSub'),
    closedReturnBtn: document.getElementById('closedReturnBtn'),
    toast: document.getElementById('toast'),
  };

  let invoice = null;
  let pollTimer = null;
  let tickTimer = null;
  let redirectTimer = null;
  let redirectStarted = false;
  let toastTimer = null;

  const NETWORK_META = {
    APTOS: { label: 'Aptos USDt', badge: 'Instant · ~$0.001', note: 'Native Tether USDt' },
    BEP20: { label: 'BEP-20 USDT', badge: 'Low fee', note: 'BNB Smart Chain' },
    TRC20: { label: 'TRC-20 USDT', badge: 'Popular', note: 'Tron network' },
    ERC20: { label: 'ERC-20 USDT', badge: 'Mainnet', note: 'Ethereum network' },
  };

  const BSC_CHAIN_PARAMS = {
    chainId: '0x38',
    chainName: 'BNB Smart Chain',
    nativeCurrency: { name: 'BNB', symbol: 'BNB', decimals: 18 },
    rpcUrls: ['https://bsc-rpc.publicnode.com'],
    blockExplorerUrls: ['https://bscscan.com'],
  };

  function showToast(text) {
    els.toast.textContent = text;
    els.toast.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => els.toast.classList.add('hidden'), 1800);
  }

  function setMsg(el, text, type = 'info') {
    if (!text) {
      el.classList.add('hidden');
      el.textContent = '';
      return;
    }
    el.className = `msg ${type}`;
    el.textContent = text;
  }

  function safeHttpUrl(raw) {
    if (!raw) return null;
    try {
      const u = new URL(raw);
      return u.protocol === 'https:' || u.protocol === 'http:' ? u : null;
    } catch {
      return null;
    }
  }

  function buildReturnUrl(inv) {
    const parsed = safeHttpUrl(inv.returnUrl);
    if (!parsed) return null;
    parsed.searchParams.set('invoiceId', inv.id);
    parsed.searchParams.set('status', inv.status);
    return parsed.toString();
  }

  function computeRawUnits(inv) {
    const micro = BigInt(inv.expectedAmountMicro);
    const scale = 10n ** BigInt(Math.max(0, (inv.decimals ?? 6) - 6));
    return micro * scale;
  }

  function encodeErc20Transfer(recipient, rawAmountBigInt) {
    const addr = recipient.toLowerCase().replace(/^0x/, '').padStart(64, '0');
    const amountHex = rawAmountBigInt.toString(16).padStart(64, '0');
    return `0xa9059cbb${addr}${amountHex}`;
  }

  async function submitVerify(txHash) {
    const res = await fetch(`/pay/${encodeURIComponent(invoiceId)}/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ txHash }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.message || 'Verification failed');
    if (data.invoice) render(data.invoice);
    return data;
  }

  async function payWithEvmWallet(inv) {
    if (!window.ethereum) {
      throw new Error('No browser wallet detected. Install Trust Wallet or MetaMask, or scan the QR code above.');
    }
    const accounts = await window.ethereum.request({ method: 'eth_requestAccounts' });
    const from = accounts[0];
    if (!from) throw new Error('Wallet connection cancelled.');

    const targetChain = inv.chainIdHex;
    const currentChain = await window.ethereum.request({ method: 'eth_chainId' });
    if (currentChain?.toLowerCase() !== targetChain.toLowerCase()) {
      try {
        await window.ethereum.request({
          method: 'wallet_switchEthereumChain',
          params: [{ chainId: targetChain }],
        });
      } catch (switchErr) {
        if (switchErr?.code === 4902 && targetChain === '0x38') {
          await window.ethereum.request({
            method: 'wallet_addEthereumChain',
            params: [BSC_CHAIN_PARAMS],
          });
        } else {
          throw new Error(`Please switch your wallet network to ${inv.networkName}.`);
        }
      }
    }

    const rawAmount = computeRawUnits(inv);
    const data = encodeErc20Transfer(inv.recipientAddress, rawAmount);

    setMsg(els.walletMsg, 'Confirm the exact USDT transfer in your wallet…', 'info');
    return window.ethereum.request({
      method: 'eth_sendTransaction',
      params: [{ from, to: inv.contractAddress, data, value: '0x0' }],
    });
  }

  async function payWithAptosWallet(inv) {
    if (!window.aptos?.signAndSubmitTransaction) {
      throw new Error('No Aptos browser wallet detected. Install Petra, or scan the QR code above with Trust Wallet.');
    }
    await window.aptos.connect();
    const rawAmount = computeRawUnits(inv).toString();
    setMsg(els.walletMsg, 'Confirm the exact Aptos USDt transfer in your wallet…', 'info');
    const pending = await window.aptos.signAndSubmitTransaction({
      type: 'entry_function_payload',
      function: '0x1::primary_fungible_store::transfer',
      type_arguments: ['0x1::fungible_asset::Metadata'],
      arguments: [inv.contractAddress, inv.recipientAddress, rawAmount],
    });
    if (!pending?.hash) throw new Error('Wallet did not return a transaction hash.');
    return pending.hash;
  }

  async function payWithTronWallet(inv) {
    if (!window.tronLink && !window.tronWeb) {
      throw new Error('No Tron wallet detected. Install TronLink, or scan the QR code above.');
    }
    if (window.tronLink?.request) {
      await window.tronLink.request({ method: 'tron_requestAccounts' });
    }
    if (!window.tronWeb?.ready) {
      throw new Error('Unlock your TronLink wallet and try again.');
    }
    const contract = await window.tronWeb.contract().at(inv.contractAddress);
    const rawAmount = computeRawUnits(inv).toString();
    setMsg(els.walletMsg, 'Confirm the exact TRC-20 USDT transfer in TronLink…', 'info');
    return contract.transfer(inv.recipientAddress, rawAmount).send();
  }

  function startAutoRedirect(inv) {
    if (redirectStarted) return;
    const url = buildReturnUrl(inv);
    if (!url) return;
    redirectStarted = true;
    els.redirectBox.classList.remove('hidden');
    els.redirectNowBtn.href = url;
    let seconds = 5;
    els.redirectText.textContent = `Redirecting you back in ${seconds}s…`;
    redirectTimer = setInterval(() => {
      seconds -= 1;
      if (seconds <= 0) {
        clearInterval(redirectTimer);
        window.location.href = url;
      } else {
        els.redirectText.textContent = `Redirecting you back in ${seconds}s…`;
      }
    }, 1000);
  }

  function updateTimer() {
    if (!invoice) return;
    if (invoice.status === 'paid' || invoice.status === 'paid_late') {
      els.timerBox.textContent = 'Verified';
      return;
    }
    if (invoice.status !== 'pending') {
      els.timerBox.textContent = invoice.status.charAt(0).toUpperCase() + invoice.status.slice(1);
      return;
    }
    const leftMs = Date.parse(invoice.expiresAt) - Date.now();
    if (leftMs <= 0) {
      els.timerBox.textContent = '00:00';
      return;
    }
    const total = Math.floor(leftMs / 1000);
    els.timerBox.textContent = `Expires ${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
  }

  function render(inv) {
    invoice = inv;
    const meta = NETWORK_META[inv.network] || { label: inv.network, badge: 'Verified', note: inv.networkName };

    // Left column summary
    els.subLabel.textContent = `Pay on ${inv.networkName}`;
    els.heroAmount.textContent = inv.expectedAmount;
    if (inv.fiatCurrency && inv.fiatAmount && inv.exchangeRate) {
      els.summaryDesc.textContent = `Locked price: ${inv.fiatAmount} ${inv.fiatCurrency} at 1 USDT = ${inv.exchangeRate} ${inv.fiatCurrency}. Includes a tiny unique tag for instant matching.`;
      els.baseAmountRow.textContent = `${inv.baseAmount} USDT (${inv.fiatAmount} ${inv.fiatCurrency})`;
    } else {
      els.summaryDesc.textContent = 'Direct wallet-to-wallet transfer with exact micro-amount matching and automatic on-chain verification.';
      els.baseAmountRow.textContent = `${inv.baseAmount || inv.expectedAmount} USDT`;
    }

    els.itemTitle.textContent = meta.label;
    els.itemMeta.textContent = `${meta.note} · Official contract`;
    els.itemAmt.textContent = `${inv.expectedAmount} USDT`;
    els.tagAmountRow.textContent = `+${inv.verificationTag || '0.0001'} USDT`;
    els.confRow.textContent = `${inv.confirmations || 0} / ${inv.requiredConfirmations || 1}`;
    els.totalDueRow.textContent = `${inv.expectedAmount} USDT`;
    els.invoiceIdText.textContent = inv.id.slice(0, 14);

    if (inv.status === 'paid' || inv.status === 'paid_late') {
      els.networkBadge.className = 'save-badge';
      els.networkBadge.textContent = inv.status === 'paid_late' ? 'Paid late' : 'Paid';
      els.networkFeeText.textContent = 'Verified on-chain';
    } else if (inv.status === 'confirming') {
      els.networkBadge.className = 'save-badge badge-confirming';
      els.networkBadge.textContent = 'Confirming';
      els.networkFeeText.textContent = 'Transfer detected';
    } else if (inv.status === 'expired' || inv.status === 'cancelled') {
      els.networkBadge.className = 'save-badge badge-closed';
      els.networkBadge.textContent = inv.status === 'expired' ? 'Expired' : 'Cancelled';
      els.networkFeeText.textContent = 'Invoice closed';
    } else {
      els.networkBadge.className = 'save-badge';
      els.networkBadge.textContent = meta.badge;
      els.networkFeeText.textContent = 'Auto-verified';
    }

    const backUrl = safeHttpUrl(inv.returnUrl);
    if (backUrl) {
      els.backLink.href = backUrl.toString();
      els.backLink.classList.remove('hidden');
    }

    // Right column states
    if (inv.status === 'paid' || inv.status === 'paid_late') {
      els.payView.classList.add('hidden');
      els.closedView.classList.add('hidden');
      els.paidView.classList.remove('hidden');
      els.paidTitle.textContent = inv.status === 'paid_late' ? 'Late payment verified' : 'Payment verified';
      els.paidAmountText.textContent = `${inv.expectedAmount} USDT received on ${inv.networkName}.`;
      els.paidStatusBadge.textContent = inv.status === 'paid_late' ? 'Paid late' : 'Paid';
      els.paidNetVal.textContent = inv.networkName;
      if (inv.explorerUrl) {
        els.paidExplorerLink.href = inv.explorerUrl;
        els.paidExplorerLink.classList.remove('hidden');
      }

      const d = inv.delivery;
      if (d && (d.unlocked || d.outOfStock)) {
        els.deliveryCard.classList.remove('hidden');
        els.deliveryLabel.textContent = d.label || (d.type === 'keys' ? 'Your license key' : 'Your download & access');
        if (d.outOfStock) {
          els.deliveryCode.textContent = `Payment received! Stock is temporarily empty — share invoice ID ${inv.id} with support.`;
          els.copyDeliveryBtn.classList.add('hidden');
          els.deliveryOpenLink.classList.add('hidden');
        } else {
          els.deliveryCode.textContent = d.content || '';
          els.copyDeliveryBtn.classList.remove('hidden');
          const singleUrl = !/\s/.test((d.content || '').trim()) ? safeHttpUrl((d.content || '').trim()) : null;
          if (singleUrl) {
            els.deliveryOpenLink.href = singleUrl.toString();
            els.deliveryOpenLink.classList.remove('hidden');
          } else {
            els.deliveryOpenLink.classList.add('hidden');
          }
        }
        if (d.instructions) {
          els.deliveryInstructions.textContent = d.instructions;
          els.deliveryInstructions.classList.remove('hidden');
        } else {
          els.deliveryInstructions.classList.add('hidden');
        }
      } else {
        els.deliveryCard.classList.add('hidden');
      }

      clearInterval(pollTimer);
      // Do not auto-redirect away when a secret key/link was just unlocked so the buyer can copy it
      if (d && d.unlocked) {
        const ret = buildReturnUrl(inv);
        if (ret) {
          els.redirectBox.classList.remove('hidden');
          els.redirectText.textContent = 'Save your unlocked item above before continuing.';
          els.redirectNowBtn.href = ret;
        }
      } else {
        startAutoRedirect(inv);
      }
      updateTimer();
      return;
    }

    if (inv.status === 'expired' || inv.status === 'cancelled') {
      els.payView.classList.add('hidden');
      els.paidView.classList.add('hidden');
      els.closedView.classList.remove('hidden');
      els.closedTitle.textContent = inv.status === 'expired' ? 'Invoice expired' : 'Invoice cancelled';
      const retUrl = buildReturnUrl(inv);
      if (retUrl) {
        els.closedReturnBtn.href = retUrl;
        els.closedReturnBtn.classList.remove('hidden');
      }
      clearInterval(pollTimer);
      updateTimer();
      return;
    }

    els.payView.classList.remove('hidden');
    els.paidView.classList.add('hidden');
    els.closedView.classList.add('hidden');

    els.netLabel.textContent = inv.networkName;
    els.netCodeText.textContent = inv.network;
    els.walletAddress.textContent = inv.recipientAddress;
    els.exactAmount.textContent = `${inv.expectedAmount} USDT`;

    const req = inv.requiredConfirmations || 1;
    const conf = inv.confirmations || 0;
    els.confCount.textContent = `${conf} / ${req}`;

    if (inv.status === 'confirming') {
      els.statusDot.className = 'status-dot dot-confirming';
      els.statusTitle.textContent = 'Payment detected — confirming…';
      els.progressBar.style.width = `${Math.max(18, Math.min(95, Math.round((conf / req) * 100)))}%`;
      els.statusHint.textContent = 'Your transfer is on-chain. Completing automatically once finalized.';
      els.walletPayBtn.disabled = true;
      els.walletBtnLabel.textContent = 'Payment sent — confirming…';
    } else {
      els.statusDot.className = 'status-dot dot-pending';
      els.statusTitle.textContent = 'Waiting for incoming transfer…';
      els.progressBar.style.width = '8%';
      els.statusHint.textContent = 'Checking blockchain automatically every 3 seconds.';
      els.walletPayBtn.disabled = false;
      els.walletBtnLabel.textContent = `Pay ${inv.expectedAmount} USDT`;
    }

    if (inv.explorerUrl && inv.txHash) {
      els.txRow.classList.remove('hidden');
      els.txLink.href = inv.explorerUrl;
      els.txLink.textContent = `${inv.txHash.slice(0, 10)}…${inv.txHash.slice(-8)} ↗`;
    }
    updateTimer();
  }

  async function fetchStatus() {
    try {
      const res = await fetch(`/pay/${encodeURIComponent(invoiceId)}/status`, { cache: 'no-store' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.message || 'Invoice not found');
      render(data.invoice);
    } catch (err) {
      els.summaryDesc.textContent = err.message;
    } finally {
      const loader = document.getElementById('igLoadingScreen');
      if (loader) loader.classList.add('is-hidden');
    }
  }

  els.copyAmountBtn.addEventListener('click', async () => {
    if (!invoice) return;
    await navigator.clipboard.writeText(invoice.expectedAmount);
    showToast(`Copied ${invoice.expectedAmount}`);
  });

  els.copyAddrBtn.addEventListener('click', async () => {
    if (!invoice) return;
    await navigator.clipboard.writeText(invoice.recipientAddress);
    showToast('Copied recipient address');
  });

  els.copyDeliveryBtn.addEventListener('click', async () => {
    const text = els.deliveryCode.textContent || '';
    if (!text) return;
    await navigator.clipboard.writeText(text);
    showToast('Copied unlocked item');
  });

  els.toggleManualBtn.addEventListener('click', () => {
    els.manualPanel.classList.toggle('hidden');
    if (!els.manualPanel.classList.contains('hidden')) {
      els.txInput.focus();
    }
  });

  els.walletPayBtn.addEventListener('click', async () => {
    if (!invoice) return;
    setMsg(els.walletMsg, '');
    els.walletPayBtn.disabled = true;
    try {
      const txHash =
        invoice.network === 'TRC20'
          ? await payWithTronWallet(invoice)
          : invoice.network === 'APTOS'
            ? await payWithAptosWallet(invoice)
            : await payWithEvmWallet(invoice);
      setMsg(els.walletMsg, 'Sent! Verifying transaction on-chain…', 'ok');
      els.manualPanel.classList.remove('hidden');
      els.txInput.value = txHash;
      await submitVerify(txHash);
    } catch (err) {
      setMsg(els.walletMsg, err.message || 'Wallet payment cancelled.', 'error');
      if (invoice?.status === 'pending') els.walletPayBtn.disabled = false;
    }
  });

  els.verifyBtn.addEventListener('click', async () => {
    const txHash = els.txInput.value.trim();
    if (!txHash) {
      setMsg(els.verifyMsg, 'Paste a transaction hash first.', 'error');
      return;
    }
    els.verifyBtn.disabled = true;
    setMsg(els.verifyMsg, 'Checking blockchain…', 'info');
    try {
      const res = await submitVerify(txHash);
      if (res.verified) {
        setMsg(els.verifyMsg, 'Verified! Updating status…', 'ok');
      } else {
        setMsg(els.verifyMsg, res.reason || 'Transfer did not match this invoice.', 'error');
      }
    } catch (err) {
      setMsg(els.verifyMsg, err.message, 'error');
    } finally {
      els.verifyBtn.disabled = false;
    }
  });

  // Boot
  els.qrImg.src = `/pay/${encodeURIComponent(invoiceId)}/qr`;
  fetchStatus();
  pollTimer = setInterval(fetchStatus, 3000);
  tickTimer = setInterval(updateTimer, 1000);

  window.addEventListener('beforeunload', () => {
    clearInterval(pollTimer);
    clearInterval(tickTimer);
    clearInterval(redirectTimer);
  });
})();
