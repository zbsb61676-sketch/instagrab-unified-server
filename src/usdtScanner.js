const TRON_USDT = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t';

async function scanPendingTronInvoices({ pool, config, mintLicenseInDb, sendLicenseEmail, sendTelegramMessage }) {
  if (!pool || !config.tronWallet) return { scanned: 0, matched: 0, skipped: true };

  const nowIso = new Date().toISOString();
  const pendingRes = await pool.query(
    `SELECT * FROM payments.invoices
     WHERE status = 'pending' AND network = 'TRC20' AND expires_at > $1
     ORDER BY created_at ASC LIMIT 25`,
    [nowIso]
  );
  if (pendingRes.rowCount === 0) return { scanned: 0, matched: 0 };

  const headers = { Accept: 'application/json' };
  if (config.tronApiKey) headers['TRON-PRO-API-KEY'] = config.tronApiKey;
  const url = `https://api.trongrid.io/v1/accounts/${encodeURIComponent(config.tronWallet)}/transactions/trc20?limit=40&only_confirmed=true&contract_address=${TRON_USDT}`;

  let data;
  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(8000) });
    if (!res.ok) return { scanned: 0, matched: 0, error: `HTTP ${res.status}` };
    data = await res.json();
  } catch (err) {
    return { scanned: 0, matched: 0, error: err.message };
  }

  const txs = Array.isArray(data?.data) ? data.data : [];
  let matched = 0;

  for (const tx of txs) {
    if (String(tx.to || '') !== config.tronWallet) continue;
    const txHash = String(tx.transaction_id || '').trim();
    if (!txHash) continue;

    let amountMicro;
    try {
      amountMicro = BigInt(String(tx.value || '0'));
    } catch {
      continue;
    }
    if (amountMicro <= 0n) continue;

    const already = await pool.query(
      'SELECT id FROM payments.processed_transactions WHERE network = $1 AND tx_hash = $2 LIMIT 1',
      ['TRC20', txHash]
    );
    if (already.rowCount > 0) continue;

    const inv = pendingRes.rows.find((row) => BigInt(String(row.expected_amount_micro)) === amountMicro);
    if (!inv) continue;

    let buyerEmail = null;
    try {
      const meta = inv.metadata_json ? JSON.parse(inv.metadata_json) : {};
      buyerEmail = meta.buyerEmail || null;
    } catch {}

    const licenseKey = await mintLicenseInDb({
      invoiceId: inv.id,
      source: 'usdt',
      buyerEmail,
      network: 'TRC20',
      amountLabel: `${inv.expected_amount_formatted} USDT`,
    });

    const paidAt = new Date().toISOString();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `UPDATE payments.invoices
         SET status='paid', tx_hash=$2, sender_address=$3, paid_amount_raw=$4,
             delivery_content=$5, delivered_at=$6, paid_at=$6, updated_at=$6
         WHERE id=$1 AND status='pending'`,
        [inv.id, txHash, tx.from || null, String(tx.value || ''), licenseKey, paidAt]
      );
      await client.query(
        `INSERT INTO payments.processed_transactions
          (network, tx_hash, log_index, invoice_id, from_address, to_address, amount_raw, amount_micro, confirmed, outcome, created_at, updated_at)
         VALUES ('TRC20', $1, 0, $2, $3, $4, $5, $6, 1, 'matched', $7, $7)
         ON CONFLICT DO NOTHING`,
        [txHash, inv.id, tx.from || null, tx.to || null, String(tx.value || ''), amountMicro.toString(), paidAt]
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      console.warn('[usdt-scanner] match commit error:', err.message);
      continue;
    } finally {
      client.release();
    }

    matched += 1;
    if (buyerEmail) {
      sendLicenseEmail(config, {
        to: buyerEmail,
        licenseKey,
        invoiceId: inv.id,
        amountLabel: `${inv.expected_amount_formatted} USDT`,
        method: 'USDT (TRC20)',
      }).catch(() => {});
    }
    sendTelegramMessage(
      config,
      config.telegramAdminChatId,
      `New InstaGrab PRO USDT Sale!\nInvoice: ${inv.id}\nNetwork: TRC20\nAmount: ${inv.expected_amount_formatted} USDT\nTx: ${txHash}\nKey: ${licenseKey}`
    ).catch(() => {});
  }

  return { scanned: txs.length, matched };
}

module.exports = { scanPendingTronInvoices };
