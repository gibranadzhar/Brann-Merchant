const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const axios = require('axios');
const GoMerchant = require('./GoMerchant');
const FormData = require("form-data");
const session = require('express-session');
const tokenManager = require('./tokenManager');
const firebaseManager = require('./firebase');
const apiKeyManager = require('./apiKeyManager');

const app = express();
const sdk = new GoMerchant();
const isVercel = Boolean(process.env.VERCEL || process.env.VERCEL_ENV || process.env.NOW_REGION || process.env.AWS_LAMBDA_FUNCTION_NAME);
const SESSION_SECRET = process.env.SESSION_SECRET || process.env.ADMIN_PASSWORD || 'gomerch-brann-session-secret-2026';
const OWNER_COOKIE_NAME = 'gomerch_owner_auth';

app.set('trust proxy', 1);
app.set('json spaces', 2);
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Session middleware untuk track password verification
app.use(session({
  secret: SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: {
    maxAge: 24 * 60 * 60 * 1000, // 24 hours
    httpOnly: true,
    sameSite: 'lax',
    secure: 'auto'
  }
}));

// Helper cookie stateless agar login Owner Portal tetap valid di multi-instance Vercel serverless
function createOwnerAuthCookieValue(ttlMs = 24 * 60 * 60 * 1000) {
  const payload = Buffer.from(JSON.stringify({ v: 1, exp: Date.now() + ttlMs })).toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifyOwnerAuthCookie(req) {
  const rawCookieHeader = req.headers.cookie;
  if (!rawCookieHeader) return false;
  const cookies = rawCookieHeader.split(';');
  for (const part of cookies) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const name = part.slice(0, idx).trim();
    if (name !== OWNER_COOKIE_NAME) continue;
    const val = decodeURIComponent(part.slice(idx + 1).trim());
    const dotIdx = val.indexOf('.');
    if (dotIdx === -1) continue;
    const payload = val.slice(0, dotIdx);
    const sig = val.slice(dotIdx + 1);
    const expectedSig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
    if (sig.length !== expectedSig.length) continue;
    if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expectedSig))) continue;
    try {
      const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
      if (data && data.v === 1 && data.exp > Date.now()) {
        return true;
      }
    } catch (e) {
      return false;
    }
  }
  return false;
}

function getClientIp(req) {
  return req.headers['cf-connecting-ip'] || req.headers['x-real-ip'] || req.headers['x-forwarded-for']?.split(',')[0].trim() || req.ip;
}

app.use((req, res, next) => {
  if (!req.session.passwordVerified && verifyOwnerAuthCookie(req)) {
    req.session.passwordVerified = true;
  }
  next();
});

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

// Initialization state (di-await sebelum request pertama diproses, wajib untuk cold start Vercel)
let initPromise = null;
let lastCloudSyncAt = 0;

async function initializeAppState() {
  if (!tokenManager.password) {
    // 🔐 UBAH PASSWORD DI SINI (atau set env ADMIN_PASSWORD — env lebih diutamakan)
    const PASSWORD = process.env.ADMIN_PASSWORD || 'Akunff+62';
    await tokenManager.setPassword(PASSWORD);
    console.log('✅ Admin password initialized (default|env).');
  }

  // 0. Sinkronisasi data dari Firebase jika terhubung
  if (firebaseManager.isReady()) {
    await Promise.all([
      tokenManager.syncFromCloud(),
      apiKeyManager.syncFromFirebase(false)
    ]);
    lastCloudSyncAt = Date.now();
  }

  // 1. Cek & aktifkan token Owner bila tersimpan di disk/cloud
  if (tokenManager.hasTokens()) {
    if (!isVercel) {
      tokenManager.setupAutoRefresh(sdk, 8 * 60 * 1000);
    }
    console.log('🛡️ [TokenManager] Sesi token Owner otomatis dipulihkan!');
  } else {
    // 2. Fallback: jika apiKeyManager memiliki token, sinkronkan ke tokenManager
    const keyWithTokens = apiKeyManager.getAll().find(k => k.tokens?.accessToken && k.tokens?.refreshToken);
    if (keyWithTokens) {
      await tokenManager.setTokens(keyWithTokens.tokens.accessToken, keyWithTokens.tokens.refreshToken);
      if (!isVercel) {
        tokenManager.setupAutoRefresh(sdk, 8 * 60 * 1000);
      }
      console.log(`🛡️ [TokenManager] Sesi dipulihkan dari API Key '${keyWithTokens.key}'!`);
    }
  }

  // 3. ⚡ Mulai 20x Armor background auto-refresh loop hanya pada long-running server (non-Vercel)
  if (!isVercel) {
    apiKeyManager.startAutoRefreshLoop(sdk, 2 * 60 * 1000);
  }
}

function ensureInitialized() {
  if (!initPromise) {
    initPromise = initializeAppState().catch(err => {
      console.error('❌ [Init] Failed to initialize state:', err.message);
      initPromise = null;
    });
  }
  return initPromise;
}

async function syncFromCloudIfStale(maxAgeMs = 5000) {
  if (!firebaseManager.isReady()) return;
  if (Date.now() - lastCloudSyncAt < maxAgeMs) return;
  lastCloudSyncAt = Date.now();
  await Promise.all([
    tokenManager.syncFromCloud(),
    apiKeyManager.syncFromFirebase(true)
  ]);
}

// Kick off initialization eagerly on boot
ensureInitialized();

// Pastikan state cloud siap sebelum route mana pun berjalan
app.use(async (req, res, next) => {
  try {
    await ensureInitialized();
    if (isVercel && firebaseManager.isReady()) {
      await syncFromCloudIfStale(5000);
    }
  } catch (err) {
    console.warn('⚠️ [InitMiddleware]', err.message);
  }
  next();
});

// ================= FUNGSI UPLOAD =================
async function toUrl(buffer, provider = "catbox") {
  if (!Buffer.isBuffer(buffer)) {
    throw new Error("Input harus buffer");
  }

  // === CATBOX ===
  if (provider === "catbox") {
    const form = new FormData();
    form.append("fileToUpload", buffer, "file.png");
    form.append("reqtype", "fileupload");

    const res = await axios.post("https://catbox.moe/user/api.php", form, {
      headers: form.getHeaders(),
      timeout: 15000
    });

    const text = typeof res.data === 'string' ? res.data.trim() : String(res.data || '');
    if (!text.startsWith("http")) throw new Error("Catbox upload gagal");
    return text;
  }

  // === FALLBACK PROVIDER (lazy-loaded agar serverless boot cepat) ===
  const { ImageUploadService } = require("node-upload-images");
  const service = new ImageUploadService(provider);
  let { directLink } = await service.uploadFromBinary(buffer, "skyzo.png");
  return directLink;
}

// ================= ROUTE HALAMAN =================
app.get('/', (req, res) => {
    res.render('index', { isPasswordProtectedReady: tokenManager.isInitialized });
});

// Token setup page (protected by password)
app.get('/auth/token-setup', (req, res) => {
    if (!req.session.passwordVerified) {
        return res.status(403).render('index', { 
            error: 'Kamu perlu verify password dulu untuk akses token setup!',
            isPasswordProtectedReady: tokenManager.isInitialized,
            showPasswordPrompt: true
        });
    }
    res.render('token-setup', { hasTokens: tokenManager.hasTokens() });
});

// ================= AUTH =================
// Verify password untuk akses token setup
app.post('/api/auth/verify-password', async (req, res) => {
    try {
        const { password } = req.body;
        if (!password) {
            return res.status(400).json({ success: false, error: 'Password wajib diisi' });
        }

        const isValid = await tokenManager.verifyPassword(password);
        if (!isValid) {
            return res.status(401).json({ success: false, error: 'Password salah!' });
        }

        // Mark session as password verified + set signed stateless cookie (penting untuk Vercel multi-instance)
        req.session.passwordVerified = true;
        res.cookie(OWNER_COOKIE_NAME, createOwnerAuthCookieValue(), {
            httpOnly: true,
            sameSite: 'lax',
            maxAge: 24 * 60 * 60 * 1000,
            path: '/',
            secure: req.secure || req.headers['x-forwarded-proto'] === 'https'
        });
        res.json({ success: true, message: 'Password verified! Redirect ke token setup...' });
    } catch (e) {
        res.status(400).json({ success: false, error: e.message });
    }
});

// Setup/Save tokens
app.post('/api/auth/tokens', async (req, res) => {
    try {
        if (!req.session.passwordVerified) {
            return res.status(403).json({ success: false, error: 'Verify password dulu!' });
        }

        const { accessToken, refreshToken } = req.body;
        
        if (!accessToken || !refreshToken) {
            return res.status(400).json({ 
                success: false, 
                error: 'Access token dan refresh token wajib diisi' 
            });
        }

        // Validate tokens dengan test API call
        try {
            await sdk.getMe(accessToken);
        } catch (e) {
            return res.status(400).json({ 
                success: false, 
                error: 'Access token tidak valid! ' + (e.response?.data?.message || e.message)
            });
        }

        // Save tokens (awaited agar tersimpan ke Firebase sebelum serverless return)
        await tokenManager.setTokens(accessToken, refreshToken);

        // Setup auto-refresh setiap 15 menit (skip otomatis di Vercel)
        tokenManager.setupAutoRefresh(sdk, 15 * 60 * 1000);

        res.json({ 
            success: true, 
            message: 'Tokens saved! Auto-refresh aktif.',
            hasTokens: true
        });
    } catch (e) {
        res.status(400).json({ success: false, error: e.message });
    }
});

// Get current token status
app.get('/api/auth/token-status', (req, res) => {
    res.json({
        hasTokens: tokenManager.hasTokens(),
        lastRefresh: tokenManager.tokens.lastRefresh,
        passwordProtected: tokenManager.isInitialized
    });
});

// ================= API KEY MANAGEMENT =================
// Public API key verification / login
app.post('/api/auth/login-apikey', async (req, res) => {
    try {
        const { apikey } = req.body;
        if (!apikey) {
            return res.status(400).json({ success: false, error: 'API Key wajib diisi!' });
        }
        let keyData = apiKeyManager.getKey(apikey);
        if (!keyData && firebaseManager.isReady()) {
            await apiKeyManager.syncFromFirebase(true);
            keyData = apiKeyManager.getKey(apikey);
        }
        if (!keyData) {
            return res.status(401).json({ success: false, error: 'API Key tidak valid atau telah dihapus!' });
        }
        res.json({ 
            success: true, 
            message: 'API Key valid!', 
            apikey: keyData.key,
            label: keyData.label,
            hasTokens: !!(keyData.tokens && keyData.tokens.accessToken && keyData.tokens.refreshToken),
            lastRefresh: keyData.tokens?.lastRefresh || null
        });
    } catch (e) {
        res.status(400).json({ success: false, error: e.message });
    }
});

// User token setup for their API Key
app.post('/api/auth/user-tokens', async (req, res) => {
    try {
        const { apikey, accessToken, refreshToken } = req.body;
        if (!apikey || !apiKeyManager.isValid(apikey)) {
            return res.status(401).json({ success: false, error: 'API Key tidak valid!' });
        }
        if (!accessToken || !refreshToken) {
            return res.status(400).json({ success: false, error: 'Access token dan refresh token wajib diisi!' });
        }
        // Test access token validity
        try {
            await sdk.getMe(accessToken);
        } catch (e) {
            return res.status(400).json({ 
                success: false, 
                error: 'Access token GoPay tidak valid! ' + (e.response?.data?.message || e.message)
            });
        }
        await apiKeyManager.setTokens(apikey, accessToken, refreshToken);
        res.json({
            success: true,
            message: 'Token GoPay berhasil disimpan untuk API Key Anda!'
        });
    } catch (e) {
        res.status(400).json({ success: false, error: e.message });
    }
});

// User key status and token info
app.post('/api/auth/user-key-info', (req, res) => {
    try {
        const { apikey } = req.body;
        if (!apikey || !apiKeyManager.isValid(apikey)) {
            return res.status(401).json({ success: false, error: 'API Key tidak valid!' });
        }
        const keyData = apiKeyManager.getKey(apikey);
        res.json({
            success: true,
            key: keyData.key,
            label: keyData.label,
            hasTokens: !!(keyData.tokens && keyData.tokens.accessToken && keyData.tokens.refreshToken),
            lastRefresh: keyData.tokens ? keyData.tokens.lastRefresh : null
        });
    } catch (e) {
        res.status(400).json({ success: false, error: e.message });
    }
});

// List all API keys (Owner only)
app.get('/api/auth/apikeys', async (req, res) => {
    if (!req.session.passwordVerified) {
        return res.status(403).json({ success: false, error: 'Verify password dulu untuk akses Owner Portal!' });
    }
    if (firebaseManager.isReady()) {
        await apiKeyManager.syncFromFirebase(true);
    }
    res.json({ success: true, keys: apiKeyManager.getAll() });
});

// Add new API key (Owner only)
app.post('/api/auth/apikeys/add', async (req, res) => {
    if (!req.session.passwordVerified) {
        return res.status(403).json({ success: false, error: 'Verify password dulu!' });
    }
    try {
        const { label, customKey } = req.body;
        const newKey = await apiKeyManager.addKey(label, customKey);
        res.json({ success: true, message: 'API Key berhasil ditambahkan!', key: newKey });
    } catch (e) {
        res.status(400).json({ success: false, error: e.message });
    }
});

// Delete API key (Owner only)
app.post('/api/auth/apikeys/delete', async (req, res) => {
    if (!req.session.passwordVerified) {
        return res.status(403).json({ success: false, error: 'Verify password dulu!' });
    }
    try {
        const { key } = req.body;
        if (!key) return res.status(400).json({ success: false, error: 'Key wajib diisi!' });
        await apiKeyManager.deleteKey(key);
        res.json({ success: true, message: 'API Key berhasil dihapus!' });
    } catch (e) {
        res.status(400).json({ success: false, error: e.message });
    }
});

// Kirim OTP
app.get('/auth/otp', async (req, res) => {
    try {
        const reqApiKey = req.query.apikey || req.headers['x-api-key'];
        if (!reqApiKey || !apiKeyManager.isValid(reqApiKey)) {
            return res.status(401).json({ 
                success: false, 
                error: 'API Key wajib diisi dan harus valid untuk meminta OTP! Silakan login dengan API Key Anda terlebih dahulu.' 
            });
        }

        let phone = req.query.phone;
        if (!phone) {
            return res.status(400).json({ 
                success: false, 
                error: 'Parameter phone wajib diisi (contoh: 08123456789 atau 628123456789)' 
            });
        }
        
        const cleanPhone = sdk.cleanPhoneNumber(phone);
        if (!cleanPhone || cleanPhone.length < 8) {
            return res.status(400).json({ 
                success: false, 
                error: 'Format nomor HP tidak valid! Masukkan nomor yang benar (contoh: 08123456789)' 
            });
        }

        const clientIp = getClientIp(req);
        const data = await sdk.requestOtp(cleanPhone, clientIp);
        const otpData = data?.data || {};

        res.json({ 
            success: true, 
            data: { 
                otp_token: otpData.otp_token,
                formatted_phone: '+62' + cleanPhone,
                channel: otpData.next_state?.state || 'sms',
                expires_in_seconds: otpData.otp_expires_in || 720,
                cooldown_seconds: otpData.next_state?.timer_in_seconds || 120,
                apikey: reqApiKey,
                message: 'Kode OTP Berhasil Dikirim! Periksa SMS dan WhatsApp resmi Gojek Anda.' 
            } 
        });
    } catch (e) {
        const errorData = e.response?.data;
        let userMessage = e.message;

        if (errorData?.errors && errorData.errors.length > 0) {
            const errObj = errorData.errors[0];
            if (errObj.code?.includes('rate_limit') || errObj.code?.includes('too_many')) {
                userMessage = 'Terlalu sering meminta OTP! Harap tunggu 2-5 menit sebelum meminta OTP kembali (limitasi Gojek).';
            } else if (errObj.code?.includes('missing_field') || errObj.code?.includes('validation')) {
                userMessage = 'Nomor HP tidak valid menurut Gojek. Pastikan nomor sudah benar dan terdaftar di akun Gojek/GoBiz.';
            } else if (errObj.code?.includes('blocked') || errObj.code?.includes('suspended')) {
                userMessage = 'Nomor HP ini diblokir sementara oleh Gojek karena aktivitas mencurigakan.';
            } else {
                userMessage = errObj.message || userMessage;
            }
        }

        res.status(400).json({ 
            success: false, 
            error: userMessage,
            details: errorData || null
        });
    }
});

// Verifikasi OTP (Otomatis simpan token & hubungkan sesi secara permanen)
app.get('/auth/verify', async (req, res) => {
    try {
        const reqApiKey = req.query.apikey || req.headers['x-api-key'] || req.body?.apikey;
        if (!reqApiKey || !apiKeyManager.isValid(reqApiKey)) {
            return res.status(401).json({ 
                success: false, 
                error: 'API Key wajib diisi dan harus valid untuk memverifikasi OTP! Silakan login dengan API Key Anda terlebih dahulu.' 
            });
        }

        const { otp, otp_token } = req.query;
        if (!otp || !otp_token) return res.status(400).json({ success: false, error: 'otp dan otp_token wajib diisi' });
        const cleanOtp = String(otp).trim();
        const clientIp = getClientIp(req);
        const data = await sdk.verifyOtp(cleanOtp, String(otp_token).trim(), clientIp);

        // AUTO-SAVE TOKENS!
        const accessToken = data?.data?.access_token || data?.access_token;
        const refreshToken = data?.data?.refresh_token || data?.refresh_token;

        let savedTo = [];
        if (accessToken && refreshToken) {
            // 1. Simpan LANGSUNG dan UTAMAKAN ke API Key user tersebut (awaited untuk Vercel serverless)!
            await apiKeyManager.setTokens(reqApiKey, accessToken, refreshToken);
            savedTo.push(`API Key (${reqApiKey})`);

            // 2. Simpan juga ke tokenManager owner jika belum ada token
            if (!tokenManager.hasTokens()) {
                await tokenManager.setTokens(accessToken, refreshToken);
                tokenManager.setupAutoRefresh(sdk, 8 * 60 * 1000);
                savedTo.push('Owner Global');
            }
        }

        res.json({ 
            success: true, 
            data,
            autoSaved: savedTo.length > 0,
            savedTo,
            apikey: reqApiKey,
            message: `🎉 OTP Berhasil Diverifikasi! Akun GoPay telah terhubung otomatis ke API Key ${reqApiKey} dan aktif permanen.`
        });
    } catch (e) {
        const errorData = e.response?.data;
        let userMessage = e.message;
        if (errorData?.errors && errorData.errors.length > 0) {
            const errObj = errorData.errors[0];
            if (errObj.code?.includes('invalid_otp') || errObj.message?.toLowerCase().includes('otp')) {
                userMessage = 'Kode OTP salah atau sudah kedaluwarsa! Silakan minta kode OTP baru.';
            } else {
                userMessage = errObj.message || userMessage;
            }
        }
        res.status(400).json({ success: false, error: userMessage, details: errorData || null });
    }
});


// Cek Status Koneksi Firebase Cloud
app.get('/api/firebase/status', (req, res) => {
  res.json({
    success: true,
    connected: firebaseManager.isReady(),
    projectId: firebaseManager.projectId || null,
    databaseURL: firebaseManager.databaseURL || null,
    mode: firebaseManager.isReady() ? 'Firebase Cloud (Persistent)' : 'Local File Fallback'
  });
});

// Setup / Update Firebase Service Account via Web / API
app.post('/api/firebase/setup', async (req, res) => {
  if (!req.session || !req.session.passwordVerified) {
    return res.status(401).json({ success: false, error: 'Unauthorized. Masukkan password admin terlebih dahulu.' });
  }
  try {
    const { serviceAccount, databaseURL } = req.body;
    if (!serviceAccount) {
      return res.status(400).json({ success: false, error: 'serviceAccount (JSON object atau string) wajib diisi!' });
    }

    let parsed = serviceAccount;
    if (typeof serviceAccount === 'string') {
      parsed = JSON.parse(serviceAccount.trim());
    }

    if (!parsed.project_id || !parsed.private_key || !parsed.client_email) {
      return res.status(400).json({ success: false, error: 'Format Service Account tidak valid. Harus memiliki project_id, client_email, dan private_key.' });
    }

    // Tulis ke serviceAccountKey.json (fallback ke /tmp di Vercel yang read-only)
    const keyPaths = [path.join(__dirname, 'serviceAccountKey.json'), '/tmp/serviceAccountKey.json'];
    for (const kp of keyPaths) {
      try {
        fs.writeFileSync(kp, JSON.stringify(parsed, null, 2), 'utf8');
        break;
      } catch (writeErr) {}
    }

    // Re-inisialisasi Firebase
    firebaseManager.init({ serviceAccount: parsed, databaseURL: databaseURL || null });

    if (firebaseManager.isReady()) {
      // Langsung sinkronkan token & apikey yang ada ke cloud
      if (tokenManager.hasTokens()) {
        await firebaseManager.saveTokens(tokenManager.getTokens());
      }
      await firebaseManager.saveApiKeys(apiKeyManager.getAll());

      return res.json({
        success: true,
        message: `🎉 Firebase Cloud Firestore berhasil terhubung ke project '${firebaseManager.projectId}'! Data sesi & API Key otomatis tersinkronisasi ke cloud.`,
        projectId: firebaseManager.projectId
      });
    } else {
      return res.status(500).json({ success: false, error: 'Gagal menginisialisasi Firebase dengan kredensial yang diberikan.' });
    }
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Auto-Restore Tokens dari Browser Cache (Saat Server Baru Selesai Reboot/Redeploy)
app.post('/api/auth/restore-tokens', async (req, res) => {
    try {
        const { accessToken, refreshToken, apikey } = req.body;
        if (!accessToken || !refreshToken) {
            return res.status(400).json({ success: false, error: 'Access token dan refresh token wajib diisi!' });
        }

        let activeAccess = accessToken;
        let activeRefresh = refreshToken;
        try {
            await sdk.getMe(activeAccess);
        } catch (tokenErr) {
            console.log('🔄 [AutoRestore] Token perlu refresh, mencoba me-refresh...');
            const refreshRes = await sdk.refreshToken(activeRefresh);
            const rData = refreshRes.data || refreshRes;
            if (rData?.access_token) {
                activeAccess = rData.access_token;
                if (rData.refresh_token) activeRefresh = rData.refresh_token;
            } else {
                throw new Error('Refresh token sudah kedaluwarsa! Silahkan verifikasi OTP baru.');
            }
        }

        await tokenManager.setTokens(activeAccess, activeRefresh);
        tokenManager.setupAutoRefresh(sdk, 8 * 60 * 1000);

        if (apikey && apiKeyManager.isValid(apikey)) {
            await apiKeyManager.setTokens(apikey, activeAccess, activeRefresh);
        } else {
            const keys = apiKeyManager.getAll();
            if (keys && keys.length > 0) {
                await apiKeyManager.setTokens(keys[0].key, activeAccess, activeRefresh);
            }
        }

        console.log('⚡ [AutoRestore] Sesi token berhasil dipulihkan secara otomatis dari browser cache!');
        res.json({
            success: true,
            message: 'Sesi & token GoPay berhasil dipulihkan secara otomatis!',
            access_token: activeAccess
        });
    } catch (e) {
        res.status(400).json({ success: false, error: e.message });
    }
});

// Refresh token
app.get('/auth/refresh/token', async (req, res) => {
    try {
        const refreshToken = req.query.refresh_token;
        if (!refreshToken) return res.status(400).json({ success: false, error: 'refresh_token wajib diisi' });
        const clientIp = getClientIp(req);
        const data = await sdk.refreshToken(refreshToken, clientIp);
        res.json({ success: true, data });
    } catch (e) {
        const errData = e.response?.data;
        let errMsg = e.message;
        if (errData?.errors?.[0]?.code === 'goid:error:unauthorized' || errData?.errors?.[0]?.message?.includes('versi aplikasi')) {
            errMsg = 'Refresh token sudah kedaluwarsa atau tidak valid! Silakan login ulang via OTP (/auth/otp) untuk mendapatkan token baru.';
        } else if (errData?.errors?.[0]?.message) {
            errMsg = errData.errors[0].message;
        }
        res.status(401).json({ 
            success: false, 
            error: errMsg,
            hint: 'Sesi GoPay Anda telah berakhir. Silakan gunakan menu /auth/otp di atas untuk meminta OTP baru.',
            details: errData || null 
        });
    }
});

// ================= API =================
// Validasi token & profil
app.get('/api/validate', async (req, res) => {
    try {
        const token = req.query.token;
        if (!token) return res.status(400).json({ success: false, error: 'token wajib diisi' });
        const data = await sdk.getMe(token);
        res.json({ success: true, user: data.user, access_token: token });
    } catch (e) {
        res.status(401).json({ success: false, error: e.response?.data || e.message });
    }
});

// Profil (me)
app.get('/api/me', async (req, res) => {
    try {
        const token = req.query.token;
        if (!token) return res.status(400).json({ success: false, error: 'token wajib diisi' });
        const data = await sdk.getMe(token);
        res.json({ success: true, data });
    } catch (e) {
        res.status(400).json({ success: false, error: e.response?.data || e.message });
    }
});

// History dengan token manual (old endpoint, tetap support)
app.get('/api/history', async (req, res) => {
    try {
        const token = req.query.token;

        if (!token) {
            return res.status(400).json({
                success: false,
                error: 'token wajib diisi'
            });
        }

        const user = await sdk.getMe(token);

        const defaultStartTime = new Date(
            Date.now() - (7 * 24 * 60 * 60 * 1000)
        ).toISOString();

        const startTime = req.query.start_time || defaultStartTime;

        const result = await sdk.getJournals(
            token,
            user.user.merchant_id,
            startTime
        );

        const data = (result.hits || [])
            .filter(item =>
                item?.metadata?.transaction?.payment_type === 'qris'
            )
            .map(item => {
                const aspi = item.metadata?.provider_metadata?.aspi;

                return {
                    id: item.id,
                    reference_id: item.reference_id,
                    status: item.status,
                    time: item.time,

                    amount: aspi?.data?.amount || 0,

                    issuer: aspi?.issuer || null,
                    acquirer: aspi?.acquirer || null,

                    merchant_name: aspi?.data?.merchant_name || null,
                    merchant_id: aspi?.data?.merchant_id || null,
                    merchant_city: aspi?.data?.merchant_city || null,

                    terminal_label:
                        aspi?.data?.additional_data?.terminal_label || null
                };
            });

        res.json({
            success: true,
            total: data.length,
            data
        });

    } catch (e) {
        res.status(400).json({
            success: false,
            error: e.response?.data || e.message
        });
    }
});

// Helper untuk memperketat & memvalidasi transaksi QRIS yang valid & sukses
function parseAndFilterQrisTransactions(hits = [], query = {}) {
    return (hits || [])
        .filter(item => {
            if (!item || !item.id) return false;

            // 1. Strict Payment Type (Hanya QRIS)
            const paymentType = (item?.metadata?.transaction?.payment_type || '').toLowerCase();
            if (paymentType !== 'qris') return false;

            // 2. Strict Status (Wajib SUCCESS / SETTLED / COMPLETED)
            const status = (item?.status || '').toUpperCase();
            const isValidStatus = status === 'SUCCESS' || status === 'SETTLED' || status === 'COMPLETED';
            if (!isValidStatus) return false;

            const aspi = item.metadata?.provider_metadata?.aspi;
            const amount = parseInt(aspi?.data?.amount || (item.amount ? item.amount / 100 : 0)) || 0;

            // Optional amount query filter (?amount=50000)
            if (query.amount && parseInt(query.amount) !== amount) {
                return false;
            }
            // Optional min_amount / max_amount query filter
            if (query.min_amount && amount < parseInt(query.min_amount)) return false;
            if (query.max_amount && amount > parseInt(query.max_amount)) return false;

            return true;
        })
        .map(item => {
            const aspi = item.metadata?.provider_metadata?.aspi;
            const rawAmount = parseInt(aspi?.data?.amount || (item.amount ? item.amount / 100 : 0)) || 0;

            return {
                id: item.id,
                reference_id: item.reference_id,
                status: item.status,
                time: item.time,
                amount: rawAmount,
                issuer: aspi?.issuer || null,
                acquirer: aspi?.acquirer || null,
                merchant_name: aspi?.data?.merchant_name || null,
                merchant_id: aspi?.data?.merchant_id || null,
                merchant_city: aspi?.data?.merchant_city || null,
                terminal_label: aspi?.data?.additional_data?.terminal_label || null
            };
        });
}

// ⭐ AUTO-MANAGED HISTORY API - Per-API-Key Multi-Tenant Auto History (Strict Security)
const handleAutoHistory = async (req, res) => {
    try {
        const reqApiKey = req.params.apikey || req.query.apikey || req.body?.apikey || req.headers['x-api-key'];
        const isOwnerSession = !!req.session.passwordVerified;

        let userTokens = null;

        if (reqApiKey && apiKeyManager.isValid(reqApiKey)) {
            userTokens = apiKeyManager.getTokens(reqApiKey);
        } else if (isOwnerSession) {
            userTokens = tokenManager.hasTokens() ? tokenManager.getTokens() : null;
        } else {
            return res.status(401).json({
                success: false,
                error: 'API Key tidak valid atau belum diisi! Gunakan URL format /api/history/auto/:apikey'
            });
        }

        if (!userTokens || !userTokens.accessToken || !userTokens.refreshToken) {
            return res.status(400).json({
                success: false,
                error: 'Token GoPay untuk API Key ini belum di-setup! Silahkan lakukan Setup Token di portal Login API Key.'
            });
        }

        // Proactively ensure valid token before API call
        if (reqApiKey && apiKeyManager.isValid(reqApiKey)) {
            await apiKeyManager.ensureValidToken(sdk, reqApiKey);
            const freshTokens = apiKeyManager.getTokens(reqApiKey);
            if (freshTokens && freshTokens.accessToken) {
                userTokens.accessToken = freshTokens.accessToken;
                if (freshTokens.refreshToken) userTokens.refreshToken = freshTokens.refreshToken;
            }
        }

        const { accessToken, refreshToken } = userTokens;

        try {
            // Fetch dengan current token
            const user = await sdk.getMe(accessToken);

            const defaultStartTime = new Date(
                Date.now() - (7 * 24 * 60 * 60 * 1000)
            ).toISOString();

            const startTime = req.query.start_time || defaultStartTime;

            const result = await sdk.getJournals(
                accessToken,
                user.user.merchant_id,
                startTime
            );

            const data = parseAndFilterQrisTransactions(result.hits, req.query);

            res.json({
                success: true,
                total: data.length,
                data,
                tokenRefreshStatus: 'using_current_token'
            });

        } catch (e) {
            // Jika current token error, coba refresh otomatis
            if (e.response?.status === 401 || e.message.includes('401')) {
                console.log(`🔄 Token expired for key ${reqApiKey || 'owner'}, trying auto-refresh...`);
                
                try {
                    const refreshResult = await sdk.refreshToken(refreshToken);
                    const resData = refreshResult.data || refreshResult;
                    const newAccessToken = resData.access_token;
                    const newRefreshToken = resData.refresh_token;
                    
                    // Update & rotate token yang tersimpan di apiKeyManager / tokenManager (awaited untuk Vercel)
                    if (reqApiKey && apiKeyManager.isValid(reqApiKey)) {
                        await apiKeyManager.updateTokens(reqApiKey, newAccessToken, newRefreshToken);
                    } else if (isOwnerSession) {
                        await tokenManager.updateTokens(newAccessToken, newRefreshToken);
                    }
                    console.log('✅ Token & Refresh Token auto-refreshed and rotated successfully!');

                    // Retry fetch dengan token baru
                    const user = await sdk.getMe(newAccessToken);
                    const defaultStartTime = new Date(
                        Date.now() - (7 * 24 * 60 * 60 * 1000)
                    ).toISOString();

                    const startTime = req.query.start_time || defaultStartTime;

                    const result = await sdk.getJournals(
                        newAccessToken,
                        user.user.merchant_id,
                        startTime
                    );

                    const data = parseAndFilterQrisTransactions(result.hits, req.query);

                    return res.json({
                        success: true,
                        total: data.length,
                        data,
                        tokenRefreshStatus: 'auto_refreshed_now'
                    });

                } catch (refreshErr) {
                    return res.status(401).json({
                        success: false,
                        error: 'Token expired dan refresh gagal! Silahkan setup ulang token GoPay di portal Login API Key.',
                        refreshError: refreshErr.response?.data || refreshErr.message
                    });
                }
            }

            throw e;
        }

    } catch (e) {
        res.status(400).json({
            success: false,
            error: e.response?.data || e.message
        });
    }
};

app.get('/api/history/auto', handleAutoHistory);
app.get('/api/history/auto/:apikey', handleAutoHistory);

// Daftar payout
app.get('/api/payouts', async (req, res) => {
    try {
        const token = req.query.token;
        if (!token) return res.status(400).json({ success: false, error: 'token wajib diisi' });
        const data = await sdk.getPayouts(token);
        res.json({ success: true, data });
    } catch (e) {
        res.status(400).json({ success: false, error: e.response?.data || e.message });
    }
});

// QRIS Dinamis → menghasilkan gambar & upload ke hosting, kembalikan URL
app.get('/api/qris/create', async (req, res) => {
    try {
        const { amount, static_qr } = req.query;
        if (!amount || !static_qr) {
            return res.status(400).json({ success: false, error: 'Parameter amount dan static_qr wajib diisi' });
        }

        // Generate QR
        const data = await sdk.createDynamicQRIS(amount, static_qr);
        const qrBuffer = Buffer.isBuffer(data.qr_buffer)
            ? data.qr_buffer
            : Buffer.from(data.qr_buffer.data);

        // Upload buffer ke image hosting
        const imageUrl = await toUrl(qrBuffer, "catbox"); // catbox lebih stabil dari pixhost.to

        res.json({
            success: true,
            image_url: imageUrl,
            amount: data.amount,
            qr_string: data.qr_string,
            created_at: data.created_at
        });
    } catch (e) {
        res.status(400).json({ success: false, error: e.response?.data || e.message });
    }
});

// Cek status pembayaran QRIS
app.get('/api/qris/status', async (req, res) => {
    try {
        const { token, amount, created_at } = req.query;
        if (!token || !amount || !created_at) {
            return res.status(400).json({ success: false, error: 'token, amount, dan created_at wajib diisi' });
        }

        const user = await sdk.getMe(token);
        const logs = await sdk.getJournals(token, user.user.merchant_id, created_at);
        const amountSearch = parseInt(amount) * 100;
        const found = logs.hits.find(h => {
            const txTime = new Date(h.time).getTime();
            const qrisTime = new Date(created_at).getTime();
            return h.amount === amountSearch && txTime >= qrisTime;
        });
        res.json({ success: true, status: found ? 'PAID' : 'PENDING', data: found || null });
    } catch (e) {
        res.status(400).json({ success: false, error: e.response?.data || e.message });
    }
});

// Cron endpoint untuk me-refresh seluruh token GoPay (cocok dipanggil Vercel Cron / cron-job.org)
app.get('/api/cron/refresh', async (req, res) => {
    try {
        if (process.env.CRON_SECRET) {
            const authHeader = req.headers['authorization'] || '';
            const querySecret = req.query.secret || '';
            if (authHeader !== `Bearer ${process.env.CRON_SECRET}` && querySecret !== process.env.CRON_SECRET) {
                return res.status(401).json({ success: false, error: 'Unauthorized cron call' });
            }
        }
        if (firebaseManager.isReady()) {
            await syncFromCloudIfStale(0);
        }
        const ownerRefreshed = await tokenManager.refreshOnce(sdk);
        await apiKeyManager.refreshAllTokens(sdk);
        res.json({
            success: true,
            runtime: isVercel ? 'vercel-serverless' : 'node-server',
            ownerRefreshed,
            totalKeys: apiKeyManager.getAll().length,
            timestamp: new Date().toISOString()
        });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

// Port internal GOPAY_PORT (default 13016) — sengaja TIDAK membaca env generik
// PORT karena Railway menyuntik PORT=8080 untuk app utama, yang bisa
// nabrak bila kedua app berjalan di environment/deployment yang sama.
// Bind 127.0.0.1 + port internal (13016): publik dilayani nginx di port 3016
// (listen 0.0.0.0:3016 TIDAK bisa bareng bind 127.0.0.1:3016 → EADDRINUSE).
const PORT = process.env.PORT || process.env.GOPAY_PORT || 13016;
const HOST = process.env.HOST || '0.0.0.0';

// Di Vercel, app di-import sebagai serverless function (jangan listen).
// Di Railway / lokal / Termux, jalan dengan app.listen.
if (!isVercel) {
    app.listen(PORT, HOST, () => console.log(`✅ Server running on http://${HOST}:${PORT}`));
}

module.exports = app;
