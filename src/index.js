const { Pool } = require('pg');
const { loadConfig } = require('./config');
const { createApp } = require('./app');

const config = loadConfig(process.env);
const pool = config.databaseUrl
  ? new Pool({ connectionString: config.databaseUrl, ssl: { rejectUnauthorized: false }, max: 5 })
  : null;

const app = createApp(config, pool);

app.listen(config.port, () => {
  console.log(`[instagrab-unified-server] listening on port ${config.port} (db=${pool ? 'postgres' : 'none'})`);
});
