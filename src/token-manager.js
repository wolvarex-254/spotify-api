const { getSpotifyToken } = require('./totp');
const { commitToken } = require('./github');

const CLIENT_ID = 'd8a5ed958d274c2e8ee717e6a4b0971d';
const APP_VERSION = '1.2.84.359.g17db506e';
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36';

let cachedToken = null;
let cachedClientToken = null;
let expiresAt = 0;
let clientTokenExpiresAt = 0;

async function fetchClientToken() {
  try {
    const res = await fetch('https://clienttoken.spotify.com/v1/clienttoken', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': UA,
        Accept: 'application/json',
      },
      body: JSON.stringify({
        client_data: {
          client_version: APP_VERSION,
          client_id: CLIENT_ID,
          js_sdk_data: {
            device_brand: 'unknown',
            device_model: 'unknown',
            os: 'linux',
            os_version: 'unknown',
            device_id: Math.random().toString(36).slice(2),
            device_type: 'computer',
          },
        },
      }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    const token = data.granted_token?.token || data.client_token || null;
    const ttl = data.granted_token?.expires_after_seconds || 3600;
    if (token) clientTokenExpiresAt = Date.now() + ttl * 1000;
    return token;
  } catch {
    return null;
  }
}

let schedulerIntervalMinutes = 30;
let refreshInFlight = null;

// getSpotifyToken() returns only the token string; capture the expiry
// timestamp from the token endpoint response during the call so the
// in-memory cache never serves a token past its stated expiration.
async function fetchTokenWithExpiry() {
  const origFetch = global.fetch;
  let expirationMs = null;
  global.fetch = async (...args) => {
    const res = await origFetch(...args);
    try {
      if (String(args[0]).includes('/api/token')) {
        const data = await res.clone().json();
        if (data && data.accessTokenExpirationTimestampMs) {
          expirationMs = data.accessTokenExpirationTimestampMs;
        }
      }
    } catch {}
    return res;
  };
  try {
    const token = await getSpotifyToken();
    return { token, expirationMs };
  } finally {
    global.fetch = origFetch;
  }
}

async function refreshToken(options = {}) {
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = (async () => {
    try {
      const { token, expirationMs } = await fetchTokenWithExpiry();
      cachedToken = token;
      const intervalMs = schedulerIntervalMinutes * 60 * 1000;
      let cacheMs = intervalMs;
      if (expirationMs) {
        // Refresh serving cache at min(interval, expiry - 2min margin).
        cacheMs = Math.min(intervalMs, expirationMs - Date.now() - 2 * 60 * 1000);
        cacheMs = Math.max(cacheMs, 60 * 1000);
      }
      expiresAt = Date.now() + cacheMs;
      console.log('[token] refreshed; serving cache valid ~' + Math.round(cacheMs / 60000) + ' min; GitHub commit ' + (options.commit === false ? 'skipped (expiry refresh)' : 'scheduled'));
      await commitToken(token, { commitToGithub: options.commit !== false });
    } catch (err) {
      console.error('[token] refresh failed:', err.message);
    } finally {
      refreshInFlight = null;
    }
  })();
  return refreshInFlight;
}

async function getToken() {
  if (cachedToken && Date.now() < expiresAt) return cachedToken;
  await refreshToken({ commit: false });
  return cachedToken;
}

async function getClientToken() {
  if (cachedClientToken && Date.now() < clientTokenExpiresAt) return cachedClientToken;
  cachedClientToken = await fetchClientToken();
  return cachedClientToken;
}

function startScheduler(intervalMinutes = 30) {
  schedulerIntervalMinutes = intervalMinutes;
  const cron = require('node-cron');
  const expr = `*/${intervalMinutes} * * * *`;
  console.log('[token] scheduler: refresh + GitHub commit every ' + intervalMinutes + ' min (cron ' + expr + '); serving cache expiry-aware');
  cron.schedule(expr, () => refreshToken({ commit: true }));
  refreshToken({ commit: true });
  fetchClientToken().then(t => { cachedClientToken = t; });
}

module.exports = { getToken, getClientToken, refreshToken, startScheduler };
