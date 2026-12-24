const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');

// 1. Shared vars + the APP_ENV switch.
const root = path.join(__dirname, '..');
dotenv.config({ path: path.join(root, '.env') });

// 2. Environment-specific vars (.env.development / .env.mac / .env.production).
//    A shell value wins over the file, e.g. `APP_ENV=development npm run dev`.
const APP_ENV = process.env.APP_ENV || 'production';
const envFile = path.join(root, `.env.${APP_ENV}`);

if (!fs.existsSync(envFile)) {
  throw new Error(`APP_ENV="${APP_ENV}" but ${envFile} does not exist`);
}
dotenv.config({ path: envFile, override: true });

console.log(`[env] APP_ENV=${APP_ENV} (loaded .env + .env.${APP_ENV})`);

module.exports = APP_ENV;
