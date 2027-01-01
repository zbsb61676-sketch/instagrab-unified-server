const crypto = require('crypto');

function loadConfig(env = process.env) {
  return {
    port: Number(env.PORT || 3000),
    nodeEnv: env.NODE_ENV || 'development',
    isProduction: (env.NODE_ENV || 'development') === 'production',
    publicBaseUrl: (env.PUBLIC_BASE_URL || 'https://instagrab.whatsaapapiservice.in').replace(/\/+$/, ''),
    databaseUrl: (env.DATABASE_URL || '').trim(),
    adminApiKey: (env.ADMIN_API_KEY || '').trim(),
    adminPanelPassword: (env.ADMIN_PANEL_PASSWORD || '').trim(),
    sessionSecret: (env.SESSION_SECRET || crypto.randomBytes(32).toString('hex')).trim(),
    zapupiApiKey: (env.ZAPUPI_API_KEY || '').trim(),
    resendApiKey: (env.RESEND_API_KEY || '').trim(),
    emailFrom: (env.EMAIL_FROM || 'InstaGrab <noreply@whatsaapapiservice.in>').trim(),
    emailReplyTo: (env.EMAIL_REPLY_TO || 'zbsb61676@gmail.com').trim(),
    telegramBotToken: (env.TELEGRAM_BOT_TOKEN || '').trim(),
    telegramBotUsername: (env.TELEGRAM_BOT_USERNAME || 'instagrablovebot').trim().replace(/^@/, ''),
    telegramWebhookSecret: (env.TELEGRAM_WEBHOOK_SECRET || '').trim(),
    telegramAdminChatId: (env.TELEGRAM_ADMIN_CHAT_ID || '').trim(),
    tronWallet: (env.TRON_WALLET_ADDRESS || '').trim(),
    tronApiKey: (env.TRON_API_KEY || '').trim(),
    bscWallet: (env.BSC_WALLET_ADDRESS || '').trim(),
    ethWallet: (env.ETH_WALLET_ADDRESS || '').trim(),
    aptosWallet: (env.APTOS_WALLET_ADDRESS || '').trim(),
    productPriceUsdt: Number(env.PRODUCT_PRICE_USDT || 6),
    priceInr: Number(env.PRICE_INR || 499),
    commissionRate: Number(env.COMMISSION_RATE || 0.2),
  };
}

module.exports = { loadConfig };
