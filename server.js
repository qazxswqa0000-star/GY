const express = require('express');
const fileUpload = require('express-fileupload');
const fs = require('fs');
const path = require('path');
const { randomUUID, randomBytes, createCipheriv, createDecipheriv, createHash } = require('crypto');
const bigInt = require('big-integer');
const { TelegramClient } = require('telegram');
const { StringSession } = require('telegram/sessions');

const app = express();
app.set('trust proxy', 1);
const PORT = process.env.PORT || 3000;

const TG_API_ID = Number(process.env.TG_API_ID);
const TG_API_HASH = typeof process.env.TG_API_HASH === 'string' ? process.env.TG_API_HASH.trim() : '';
if (!Number.isSafeInteger(TG_API_ID) || TG_API_ID <= 0) throw new Error('Set a valid TG_API_ID environment variable.');
if (typeof TG_API_HASH !== 'string' || !TG_API_HASH.trim()) throw new Error('Set TG_API_HASH in the environment.');

const configuredShareSecret = process.env.SHARE_SECRET;
let shareSecretMaterial;
if (typeof configuredShareSecret !== 'string' || !configuredShareSecret.trim()) {
    if (process.env.NODE_ENV === 'production') throw new Error('SHARE_SECRET is required in production.');
    shareSecretMaterial = randomBytes(32);
    console.warn('SHARE_SECRET is unset; using an ephemeral development key. Set SHARE_SECRET for persistent share links and production.');
} else {
    if (Buffer.byteLength(configuredShareSecret, 'utf8') < 32) throw new Error('SHARE_SECRET must contain at least 32 bytes.');
    shareSecretMaterial = configuredShareSecret;
}
const SECRET_KEY = createHash('sha256').update(shareSecretMaterial).digest();
const LEGACY_SECRET_KEY = createHash('sha256').update(TG_API_HASH).digest();
const configuredAllowedPhones = process.env.ALLOWED_PHONE;
const ALLOWED_PHONES = typeof configuredAllowedPhones === 'string' && configuredAllowedPhones.trim()
    ? configuredAllowedPhones.split(',').map(phone => phone.trim()).filter(Boolean)
    : [];
if (typeof configuredAllowedPhones === 'string' && configuredAllowedPhones.trim() && !ALLOWED_PHONES.length) {
    throw new Error('ALLOWED_PHONE must contain at least one phone number.');
}
if (ALLOWED_PHONES.some(phone => !/^\d{10,15}$/.test(phone))) {
    throw new Error('ALLOWED_PHONE must be a comma-separated list of phone numbers containing 10 to 15 digits each.');
}

function isPhoneAllowed(phone) {
    return ALLOWED_PHONES.length === 0 || ALLOWED_PHONES.includes(phone);
}

const UPLOAD_DIR = path.join(__dirname, 'uploads');
const TEMP_DIR = path.join(UPLOAD_DIR, '.tmp');
const THUMB_DIR = path.join(UPLOAD_DIR, '.thumbs');
const SESSIONS_DIR = path.join(__dirname, 'sessions');

fs.mkdirSync(TEMP_DIR, { recursive: true });
fs.mkdirSync(THUMB_DIR, { recursive: true });
fs.mkdirSync(SESSIONS_DIR, { recursive: true });
fs.mkdirSync(path.join(__dirname, 'public'), { recursive: true });

app.use((req, res, next) => {
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    next();
});

app.use('/vendor', express.static(path.join(__dirname, 'public'), {
    dotfiles: 'deny',
    index: false,
    maxAge: '1h'
}));

function createSlidingWindowLimiter(limit, windowMs) {
    const requestsByIp = new Map();
    let lastCleanup = 0;

    return (req, res, next) => {
        const now = Date.now();
        const cutoff = now - windowMs;
        const ip = req.ip || req.socket.remoteAddress || 'unknown';
        const timestamps = (requestsByIp.get(ip) || []).filter(timestamp => timestamp > cutoff);

        if (timestamps.length >= limit) {
            const retryAfter = Math.max(1, Math.ceil((timestamps[0] + windowMs - now) / 1000));
            res.setHeader('Retry-After', String(retryAfter));
            return res.status(429).json({ success: false, message: 'Too many requests. Please try again later.' });
        }

        timestamps.push(now);
        requestsByIp.set(ip, timestamps);

        if (now - lastCleanup > windowMs) {
            for (const [address, entries] of requestsByIp) {
                const recentEntries = entries.filter(timestamp => timestamp > cutoff);
                if (recentEntries.length) requestsByIp.set(address, recentEntries);
                else requestsByIp.delete(address);
            }
            lastCleanup = now;
        }
        next();
    };
}

const authAttemptLimiter = createSlidingWindowLimiter(8, 15 * 60 * 1000);
const publicReadLimiter = createSlidingWindowLimiter(120, 60 * 1000);

app.use((req, res, next) => {
    if (['/api/login', '/api/verify', '/api/restore-session'].includes(req.path)) {
        return authAttemptLimiter(req, res, next);
    }
    if (req.path.startsWith('/s/') || req.path.startsWith('/f/')) {
        return publicReadLimiter(req, res, next);
    }
    next();
});

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(fileUpload({
    useTempFiles: true,
    tempFileDir: TEMP_DIR,
    createParentPath: true,
    limits: { fileSize: 2 * 1024 * 1024 * 1024 }
}));

const activeUsers = {};
const phoneClients = {};
const userDbCache = {}; // { [phone]: { msgId, data: { folders: [], fileFolders: {} } } }
const dbSaveTimers = {};

const FILE_ID_PATTERN = /^tg-\d+$/;
const FOLDER_ID_PATTERN = /^fld-[a-f0-9-]+$/;

function isValidFileId(value) {
    if (typeof value !== 'string' || !FILE_ID_PATTERN.test(value)) return false;
    const messageId = Number(value.slice(3));
    return Number.isSafeInteger(messageId) && messageId > 0;
}

function isValidFolderId(value) {
    return typeof value === 'string' && FOLDER_ID_PATTERN.test(value);
}

app.param('fileId', (req, res, next, fileId) => {
    if (!isValidFileId(fileId)) return res.status(400).json({ success: false, message: 'Invalid file ID.' });
    next();
});

app.param('folderId', (req, res, next, folderId) => {
    if (!isValidFolderId(folderId)) return res.status(400).json({ success: false, message: 'Invalid folder ID.' });
    next();
});

function encryptToken(obj) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', SECRET_KEY, iv);
    let enc = cipher.update(JSON.stringify(obj), 'utf8', 'hex');
    enc += cipher.final('hex');
    return `v3.${iv.toString('hex')}.${cipher.getAuthTag().toString('hex')}.${enc}`;
}

function decryptToken(token) {
    try {
        const parts = String(token).split('.');
        if (parts[0] === 'v3') {
            if (parts.length !== 4) return null;
            const iv = Buffer.from(parts[1], 'hex');
            const authTag = Buffer.from(parts[2], 'hex');
            if (iv.length !== 12 || authTag.length !== 16 || !/^(?:[a-f0-9]{2})*$/i.test(parts[3])) return null;
            const decipher = createDecipheriv('aes-256-gcm', SECRET_KEY, iv);
            decipher.setAuthTag(authTag);
            let dec = decipher.update(parts[3], 'hex', 'utf8');
            dec += decipher.final('utf8');
            return JSON.parse(dec);
        }

        if (parts[0] === 'v2') {
            if (parts.length !== 4) return null;
            const iv = Buffer.from(parts[1], 'hex');
            const authTag = Buffer.from(parts[3], 'hex');
            if (iv.length !== 12 || authTag.length !== 16 || !/^(?:[a-f0-9]{2})*$/i.test(parts[2])) return null;
            const decipher = createDecipheriv('aes-256-gcm', LEGACY_SECRET_KEY, iv);
            decipher.setAuthTag(authTag);
            let dec = decipher.update(parts[2], 'hex', 'utf8');
            dec += decipher.final('utf8');
            return JSON.parse(dec);
        }

        return null;
    } catch {
        return null;
    }
}

function decryptFolderToken(token) {
    if (!/^(?:v2|v3)\./.test(String(token))) return null;
    return decryptToken(token);
}

function saveSessionDisk(phone, sessionString) {
    if (!sessionString) return;
    fs.writeFileSync(path.join(SESSIONS_DIR, `${phone}.session`), sessionString, 'utf8');
}

function loadSessionDisk(phone) {
    const envKey = `SESSION_${phone}`;
    if (process.env[envKey]) return process.env[envKey].trim();
    const p = path.join(SESSIONS_DIR, `${phone}.session`);
    if (fs.existsSync(p)) return fs.readFileSync(p, 'utf8').trim();
    return '';
}

function setUserIdCookie(req, res, userId, clear = false) {
    const forwardedProto = req.headers['x-forwarded-proto'];
    const isHttps = req.secure || (
        typeof forwardedProto === 'string' &&
        forwardedProto.split(',')[0].trim().toLowerCase() === 'https'
    );
    const cookieValue = clear ? 'td_user_id=; Max-Age=0' : `td_user_id=${userId}`;
    res.setHeader('Set-Cookie', `${cookieValue}; Path=/; HttpOnly; SameSite=Lax${isHttps ? '; Secure' : ''}`);
}

function rotateUserSession(req, res, currentUserId, user) {
    const newUserId = randomUUID();
    delete activeUsers[currentUserId];
    activeUsers[newUserId] = user;
    setUserIdCookie(req, res, newUserId);
}

function getUserId(req, res) {
    const cookieHeader = req.headers.cookie || '';
    const userCookie = cookieHeader.split(';').map(cookie => cookie.trim()).find(cookie => cookie.startsWith('td_user_id='));
    const candidate = userCookie ? userCookie.slice('td_user_id='.length) : '';
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(candidate)) {
        return candidate;
    }

    const userId = randomUUID();
    setUserIdCookie(req, res, userId);
    return userId;
}

// Security Middleware
app.use((req, res, next) => {
    const publicPaths = ['/login.html', '/api/login', '/verify.html', '/api/verify', '/api/restore-session', '/api/logout'];
    if (
        publicPaths.includes(req.path) ||
        req.path.startsWith('/s/') ||
        req.path.startsWith('/f/') ||
        (req.path.endsWith('.html') && req.path !== '/index.html')
    ) {
        return next();
    }

    const userId = getUserId(req, res);
    if (!activeUsers[userId] || !activeUsers[userId].isLoggedIn) {
        if (req.path.startsWith('/api/')) {
            return res.status(401).json({ success: false, message: 'Please login to access files.' });
        }
        return res.redirect('/login.html');
    }
    next();
});

// Telegram Saved Messages-এ Folder Metadata সেভ ও লোড করা
async function getDriveDb(client, phone) {
    if (userDbCache[phone]) {
        const data = userDbCache[phone].data;
        if (!data.customNames || typeof data.customNames !== 'object' || Array.isArray(data.customNames)) data.customNames = {};
        if (!Array.isArray(data.starred)) data.starred = [];
        return userDbCache[phone];
    }

    const localDbPath = path.join(SESSIONS_DIR, `${phone}.db.json`);
    if (fs.existsSync(localDbPath)) {
        try {
            const cached = JSON.parse(fs.readFileSync(localDbPath, 'utf8'));
            const parsed = cached && cached.data ? cached.data : cached;
            userDbCache[phone] = {
                msgId: cached && cached.msgId ? cached.msgId : null,
                data: normalizeDriveDbData(parsed)
            };
            return userDbCache[phone];
        } catch {}
    }

    const messages = await client.getMessages('me', { search: '#TELEDRIVE_DB', limit: 5 });
    const dbMsg = messages.find(m => m && m.message && (
        m.message === '#TELEDRIVE_DB' ||
        m.message.startsWith('#TELEDRIVE_DB\n')
    ));

    if (dbMsg) {
        try {
            let jsonStr = null;
            if (dbMsg.media) {
                const downloaded = await client.downloadMedia(dbMsg, {});
                if (Buffer.isBuffer(downloaded)) {
                    jsonStr = downloaded.toString('utf8');
                } else if (downloaded && ArrayBuffer.isView(downloaded)) {
                    jsonStr = Buffer.from(downloaded.buffer, downloaded.byteOffset, downloaded.byteLength).toString('utf8');
                } else if (typeof downloaded === 'string') {
                    jsonStr = downloaded;
                }
            }
            if (!jsonStr && dbMsg.message.startsWith('#TELEDRIVE_DB\n')) {
                jsonStr = dbMsg.message.replace('#TELEDRIVE_DB\n', '');
            }
            const parsed = JSON.parse(jsonStr);
            userDbCache[phone] = {
                msgId: dbMsg.id,
                data: normalizeDriveDbData(parsed)
            };
            fs.writeFileSync(localDbPath, JSON.stringify(userDbCache[phone]), 'utf8');
            return userDbCache[phone];
        } catch {}
    }

    const initialData = { folders: [], fileFolders: {}, customNames: {}, starred: [], trashed: {} };
    const dbState = { msgId: null, data: initialData };
    await saveDriveDb(client, phone, dbState);
    return userDbCache[phone];
}

function normalizeDriveDbData(parsed) {
    return {
        folders: parsed && Array.isArray(parsed.folders) ? parsed.folders : [],
        fileFolders: parsed && parsed.fileFolders && typeof parsed.fileFolders === 'object' && !Array.isArray(parsed.fileFolders) ? parsed.fileFolders : {},
        customNames: parsed && parsed.customNames && typeof parsed.customNames === 'object' && !Array.isArray(parsed.customNames) ? parsed.customNames : {},
        starred: parsed && Array.isArray(parsed.starred) ? parsed.starred.filter(id => typeof id === 'string') : [],
        trashed: parsed && parsed.trashed && typeof parsed.trashed === 'object' && !Array.isArray(parsed.trashed) ? parsed.trashed : {}
    };
}

async function saveDriveDb(client, phone, dbState) {
    if (!dbState.data.customNames || typeof dbState.data.customNames !== 'object' || Array.isArray(dbState.data.customNames)) dbState.data.customNames = {};
    if (!Array.isArray(dbState.data.starred)) dbState.data.starred = [];
    dbState.data = normalizeDriveDbData(dbState.data);
    userDbCache[phone] = dbState;

    const localDbPath = path.join(SESSIONS_DIR, `${phone}.db.json`);
    try {
        fs.writeFileSync(localDbPath, JSON.stringify(dbState), 'utf8');
    } catch (err) {
        console.error('saveDriveDb local cache failed:', err);
    }

    let tempDbPath = null;
    try {
        if (!client.connected) await client.connect();

        tempDbPath = path.join(TEMP_DIR, `${phone}-${randomUUID()}-teledrive_db.json`);
        fs.writeFileSync(tempDbPath, JSON.stringify(dbState.data), 'utf8');
        const sent = await client.sendFile('me', {
            file: tempDbPath,
            fileName: 'teledrive_db.json',
            caption: '#TELEDRIVE_DB'
        });
        const message = Array.isArray(sent) ? sent[0] : sent;
        if (!message || !message.id) throw new Error('Failed to get Telegram database message ID');

        const oldMsgId = dbState.msgId;
        dbState.msgId = message.id;
        userDbCache[phone] = dbState;
        try {
            fs.writeFileSync(localDbPath, JSON.stringify(dbState), 'utf8');
        } catch (err) {
            console.error('saveDriveDb local cache failed:', err);
        }
        if (oldMsgId && oldMsgId !== message.id) {
            try {
                await client.deleteMessages('me', [oldMsgId], { revoke: true });
            } catch {}
        }
        return true;
    } catch (err) {
        console.error('saveDriveDb failed:', err);
        try {
            fs.writeFileSync(localDbPath, JSON.stringify(dbState), 'utf8');
        } catch (cacheError) {
            console.error('saveDriveDb local cache failed:', cacheError);
        }
        return false;
    } finally {
        if (tempDbPath) fs.rm(tempDbPath, { force: true }, () => {});
    }
}

function queueDriveDbSave(client, phone, dbState) {
    if (!dbState.data.customNames || typeof dbState.data.customNames !== 'object' || Array.isArray(dbState.data.customNames)) dbState.data.customNames = {};
    if (!Array.isArray(dbState.data.starred)) dbState.data.starred = [];
    dbState.data = normalizeDriveDbData(dbState.data);
    userDbCache[phone] = dbState;
    fs.writeFileSync(path.join(SESSIONS_DIR, `${phone}.db.json`), JSON.stringify(dbState), 'utf8');

    if (dbSaveTimers[phone]) clearTimeout(dbSaveTimers[phone]);
    dbSaveTimers[phone] = setTimeout(async () => {
        delete dbSaveTimers[phone];
        try {
            await saveDriveDb(client, phone, dbState);
        } catch (error) {
            console.error(`Debounced drive database save failed for ${phone}:`, error.message);
        }
    }, 15000);
}

app.post('/api/db/flush', async (req, res) => {
    try {
        const user = activeUsers[getUserId(req, res)];
        const telegramClient = await requireTelegramClient(req, res);
        if (!telegramClient) return;

        if (dbSaveTimers[user.phone]) {
            clearTimeout(dbSaveTimers[user.phone]);
            delete dbSaveTimers[user.phone];
        }

        let dbState = userDbCache[user.phone];
        if (!dbState) {
            dbState = await getDriveDb(telegramClient, user.phone);
        } else {
            fs.writeFileSync(
                path.join(SESSIONS_DIR, `${user.phone}.db.json`),
                JSON.stringify(dbState),
                'utf8'
            );
        }

        const saved = await saveDriveDb(telegramClient, user.phone, dbState);
        res.json({ success: true, uploaded: Boolean(saved) });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

function getDisplayFolders(dbState) {
    return dbState.data.folders
        .filter(folder => !dbState.data.trashed[folder.id])
        .map(folder => ({
        ...folder,
        name: dbState.data.customNames[folder.id] || folder.name,
        starred: dbState.data.starred.includes(folder.id)
    }));
}

function isDescendantOrSelf(folders, targetFolderId, allowedRootFolderId) {
    if (targetFolderId === allowedRootFolderId) return true;

    const foldersById = new Map(folders.map(folder => [folder.id, folder]));
    const visited = new Set();
    let currentFolderId = targetFolderId;

    while (currentFolderId) {
        if (currentFolderId === allowedRootFolderId) return true;
        if (visited.has(currentFolderId)) return false;
        visited.add(currentFolderId);

        const folder = foldersById.get(currentFolderId);
        if (!folder || !folder.parentId) return false;
        currentFolderId = folder.parentId;
    }

    return false;
}

function isValidDisplayName(name) {
    return typeof name === 'string' && name.trim().length > 0 && Array.from(name.trim()).length <= 255;
}

// Step 1: Login
app.post('/api/login', async (req, res) => {
    const phoneNumber = req.body && req.body.phone_number;
    if (typeof phoneNumber !== 'string' || !phoneNumber.trim()) {
        return res.status(400).send('সঠিক ফোন নম্বর দিন (যেমন: +8801...)');
    }

    const cleanPhone = phoneNumber.trim();
    const safePhone = cleanPhone.replace(/\D/g, '');
    if (!/^\d{10,15}$/.test(safePhone)) {
        return res.status(400).send('কান্ট্রি কোডসহ সঠিক ফোন নম্বর দিন (যেমন: +88017...)');
    }
    if (!isPhoneAllowed(safePhone)) {
        return res.status(403).send('এই ফোন নম্বর দিয়ে লগইন করার অনুমতি নেই।');
    }

    const userId = getUserId(req, res);
    const savedStr = loadSessionDisk(safePhone);
    let client = new TelegramClient(new StringSession(savedStr), TG_API_ID, TG_API_HASH, { connectionRetries: 5 });

    if (savedStr) {
        try {
            await client.connect();
            if (await client.isUserAuthorized()) {
                const telegramUser = await client.getMe();
                const accountPhone = String(telegramUser.phone || '').replace(/\D/g, '');
                if (accountPhone === safePhone && isPhoneAllowed(accountPhone)) {
                    rotateUserSession(req, res, userId, { client, phone: safePhone, isLoggedIn: true, sessionStr: savedStr });
                    phoneClients[safePhone] = client;
                    return res.redirect('/');
                }
            }
        } catch {}
        try {
            if (client.connected) await client.disconnect();
        } catch {}
        client = new TelegramClient(new StringSession(), TG_API_ID, TG_API_HASH, { connectionRetries: 5 });
    }

    activeUsers[userId] = {
        client,
        resolvers: {},
        phone: safePhone,
        isLoggedIn: false
    };

    const readyPromise = client.start({
        phoneNumber: async () => cleanPhone,
        phoneCode: async () => new Promise(resolve => { activeUsers[userId].resolvers.phoneCode = resolve; }),
        password: async () => new Promise(resolve => { activeUsers[userId].resolvers.password = resolve; }),
        onError: (err) => console.log(`[${safePhone}] Login Error:`, err.message || err),
    });

    readyPromise.catch(() => {});
    activeUsers[userId].clientReady = readyPromise;

    res.redirect('/verify.html');
});

// Step 2: Verify OTP
app.post('/api/verify', async (req, res) => {
    const userId = getUserId(req, res);
    const user = activeUsers[userId];

    if (!user || !user.resolvers || !user.clientReady || user.isLoggedIn) {
        return res.status(400).send('সেশন শেষ হয়ে গেছে। আবার /login.html থেকে চেষ্টা করুন।');
    }
    if (!isPhoneAllowed(user.phone)) return res.status(403).send('এই ফোন নম্বর দিয়ে লগইন করার অনুমতি নেই।');

    const phoneCode = req.body && typeof req.body.phone_code === 'string' ? req.body.phone_code.trim() : '';
    const password = req.body && typeof req.body.password === 'string' ? req.body.password.trim() : '';
    if (user.resolvers.phoneCode) user.resolvers.phoneCode(phoneCode);
    if (user.resolvers.password) user.resolvers.password(password);

    try {
        await user.clientReady;
        if (!user.client.connected) await user.client.connect();

        const sessionStr = user.client.session.save();
        saveSessionDisk(user.phone, sessionStr);

        user.isLoggedIn = true;
        user.sessionStr = sessionStr;
        phoneClients[user.phone] = user.client;
        console.log(`[${user.phone}] Connected!`);
        rotateUserSession(req, res, userId, user);
        res.redirect('/');
    } catch (err) {
        console.error('Verification failed:', err.message || err);
        delete activeUsers[userId];
        res.status(400).send('কোড বা পাসওয়ার্ড ভুল হয়েছে। পেছনে গিয়ে আবার চেষ্টা করুন।');
    }
});

// সেশন অটো-রিস্টোর এন্ডপয়েন্ট
app.post('/api/restore-session', async (req, res) => {
    const phone = req.body && req.body.phone;
    const sessionStr = req.body && req.body.sessionStr;
    if (typeof phone !== 'string' || !phone.trim() || typeof sessionStr !== 'string' || !sessionStr.trim()) {
        return res.status(400).json({ success: false });
    }

    try {
        const safePhone = phone.replace(/\D/g, '');
        if (!/^\d{10,15}$/.test(safePhone)) return res.status(400).json({ success: false, message: 'Invalid phone number.' });
        if (!isPhoneAllowed(safePhone)) return res.status(403).json({ success: false, message: 'This phone number is not allowed.' });
        const client = new TelegramClient(new StringSession(sessionStr), TG_API_ID, TG_API_HASH, { connectionRetries: 5 });
        await client.connect();
        if (!(await client.isUserAuthorized())) return res.status(401).json({ success: false });
        const telegramUser = await client.getMe();
        const accountPhone = String(telegramUser.phone || '').replace(/\D/g, '');
        if (accountPhone !== safePhone || !isPhoneAllowed(accountPhone)) {
            await client.disconnect();
            return res.status(403).json({ success: false, message: 'Session phone does not match the allowed account.' });
        }

        const userId = getUserId(req, res);
        saveSessionDisk(safePhone, sessionStr);
        rotateUserSession(req, res, userId, { client, phone: safePhone, isLoggedIn: true, sessionStr });
        phoneClients[safePhone] = client;
        res.json({ success: true });
    } catch {
        res.status(500).json({ success: false });
    }
});

app.get('/api/session-info', async (req, res) => {
    const user = activeUsers[getUserId(req, res)];
    if (!user || !user.isLoggedIn) return res.status(401).json({ success: false });
    try {
        const telegramUser = await user.client.getMe();
        const firstName = telegramUser.firstName || '';
        const username = telegramUser.username || '';
        const displayName = [firstName, telegramUser.lastName || ''].filter(Boolean).join(' ') || username || user.phone;
        res.json({
            success: true,
            phone: user.phone,
            firstName,
            username,
            displayName,
            apiId: TG_API_ID,
            apiHash: TG_API_HASH,
            sessionStr: user.sessionStr || loadSessionDisk(user.phone)
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.post('/api/logout', async (req, res) => {
    const userId = getUserId(req, res);
    const user = activeUsers[userId];
    delete activeUsers[userId];
    setUserIdCookie(req, res, '', true);

    if (user && user.phone) {
        try {
            await fs.promises.rm(path.join(SESSIONS_DIR, `${user.phone}.session`), { force: true });
        } catch (error) {
            console.error('Could not remove saved Telegram session during logout:', error.message);
            return res.status(500).json({ success: false, message: 'Could not remove the saved session.' });
        }
    }

    if (user && user.client && user.client.connected) {
        try {
            await user.client.disconnect();
        } catch (error) {
            console.error('Telegram disconnect failed during logout:', error.message);
        }
    }

    res.json({ success: true });
});
async function getClientForPhone(phone) {
    if (phoneClients[phone]) {
        if (!phoneClients[phone].connected) await phoneClients[phone].connect();
        return phoneClients[phone];
    }
    const savedStr = loadSessionDisk(phone);
    if (!savedStr) return null;
    const client = new TelegramClient(new StringSession(savedStr), TG_API_ID, TG_API_HASH, { connectionRetries: 5 });
    await client.connect();
    phoneClients[phone] = client;
    return client;
}

async function requireTelegramClient(req, res) {
    const userId = getUserId(req, res);
    const user = activeUsers[userId];
    if (!user || !user.client || !user.isLoggedIn) {
        res.status(401).json({ success: false, message: 'Please login again.' });
        return null;
    }
    try {
        if (!user.client.connected) await user.client.connect();
        phoneClients[user.phone] = user.client;
        return user.client;
    } catch {
        res.status(503).json({ success: false, message: 'Session error. Please login again.' });
        return null;
    }
}

function safeFileName(name) {
    return path.basename(name || 'file').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '');
}

function escapeHtml(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, character => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
    })[character]);
}

function safeScriptJson(value) {
    return JSON.stringify(value).replace(/[<>&]/g, character => ({
        '<': '\\u003c',
        '>': '\\u003e',
        '&': '\\u0026'
    })[character]);
}

function getMediaInfo(message) {
    const media = message.media;
    if (!media) return null;
    if (media.className === 'MessageMediaDocument' && media.document) {
        const doc = media.document;
        const attr = doc.attributes || [];
        const fileAttr = attr.find(a => a.className === 'DocumentAttributeFilename');
        const vidAttr = attr.find(a => a.className === 'DocumentAttributeVideo');
        const audAttr = attr.find(a => a.className === 'DocumentAttributeAudio');
        const fallback = vidAttr ? `Video_${message.id}.mp4` : audAttr ? `Audio_${message.id}.mp3` : `File_${message.id}`;

        return {
            name: safeFileName(fileAttr && fileAttr.fileName ? fileAttr.fileName : fallback),
            size: Number(doc.size) || 0,
            type: vidAttr ? (doc.mimeType && doc.mimeType.startsWith('video/') ? doc.mimeType : 'video/mp4') :
                  audAttr ? (doc.mimeType && doc.mimeType.startsWith('audio/') ? doc.mimeType : 'audio/mpeg') :
                  doc.mimeType || 'application/octet-stream',
            hasThumb: Boolean(doc.thumbs && doc.thumbs.length > 0)
        };
    }
    if (media.className === 'MessageMediaPhoto' && media.photo) {
        const sizes = media.photo.sizes || [];
        const validSize = [...sizes].reverse().find(s => s && s.size);
        return {
            name: `Photo_${message.id}.jpg`,
            size: Number((validSize || {}).size) || 0,
            type: 'image/jpeg',
            hasThumb: true
        };
    }
    return null;
}

function setFileHeaders(res, name, type, download) {
    const normalizedType = String(type || '').toLowerCase().split(';')[0].trim();
    const isMediaStream = !download && type && (
        type.startsWith('video/') ||
        type.startsWith('audio/') ||
        type.startsWith('image/')
    );
    const isActiveContent = /\.(?:html?|svg|xml)$/i.test(String(name || '')) ||
        normalizedType === 'text/html' ||
        normalizedType === 'application/xhtml+xml' ||
        normalizedType === 'image/svg+xml' ||
        normalizedType === 'text/xml' ||
        normalizedType === 'application/xml' ||
        normalizedType.endsWith('+xml');
    const contentType = isActiveContent
        ? 'application/octet-stream'
        : (download || isMediaStream ? (type || 'application/octet-stream') : 'application/octet-stream');
    res.setHeader('Content-Type', contentType);
    if (download) {
        res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(name)}`);
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
}

async function streamTelegramMedia(req, res, telegramClient, message, info, download) {
    if (download || !info.size || !(info.type.startsWith('video/') || info.type.startsWith('audio/'))) {
        const tempPath = path.join(TEMP_DIR, `${randomUUID()}-${info.name}`);
        try {
            await telegramClient.downloadMedia(message, { outputFile: tempPath, workers: 1 });
        } catch (error) {
            fs.rm(tempPath, { force: true }, () => {});
            throw error;
        }
        setFileHeaders(res, info.name, info.type, download);
        return res.sendFile(tempPath, error => {
            fs.rm(tempPath, { force: true }, () => {});
            if (error && !res.headersSent) {
                res.removeHeader('Content-Type');
                res.removeHeader('Content-Disposition');
                res.status(error.statusCode || 500).json({ success: false, message: 'ফাইল পাঠানো যায়নি।' });
            }
        });
    }

    setFileHeaders(res, info.name, info.type, download);
    const totalSize = info.size;
    const range = req.headers.range;
    let start = 0;
    let end = totalSize - 1;

    if (range) {
        const match = /^bytes=(\d*)-(\d*)$/i.exec(range.trim());
        if (!match || (!match[1] && !match[2])) {
            res.setHeader('Content-Range', `bytes */${totalSize}`);
            return res.status(416).end();
        }

        if (match[1]) {
            start = Number(match[1]);
            end = match[2] ? Number(match[2]) : totalSize - 1;
        } else {
            const suffixLength = Number(match[2]);
            if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
                res.setHeader('Content-Range', `bytes */${totalSize}`);
                return res.status(416).end();
            }
            start = Math.max(totalSize - suffixLength, 0);
        }

        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= totalSize || end < start) {
            res.setHeader('Content-Range', `bytes */${totalSize}`);
            return res.status(416).end();
        }
        end = Math.min(end, totalSize - 1);
        res.status(206);
        res.setHeader('Content-Range', `bytes ${start}-${end}/${totalSize}`);
    } else {
        res.status(200);
    }

    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Length', end - start + 1);

    const alignedOffset = Math.floor(start / 4096) * 4096;
    let skipBytes = start - alignedOffset;
    let remaining = end - start + 1;
    let aborted = false;

    res.on('close', () => {
        if (!res.writableEnded) aborted = true;
    });

    try {
        for await (const chunk of telegramClient.iterDownload({
            file: message.media,
            offset: bigInt(alignedOffset),
            requestSize: 512 * 1024
        })) {
            if (aborted || remaining <= 0) break;
            let slice = chunk;
            if (skipBytes > 0) {
                const bytesToSkip = Math.min(skipBytes, slice.length);
                slice = slice.slice(bytesToSkip);
                skipBytes -= bytesToSkip;
            }
            if (skipBytes > 0) continue;
            if (slice.length > remaining) {
                slice = slice.slice(0, remaining);
            }
            remaining -= slice.length;
            if (!res.write(slice)) {
                await new Promise(resolve => {
                    const cleanup = () => {
                        res.removeListener('drain', onDrain);
                        res.removeListener('close', onClose);
                    };
                    const onDrain = () => {
                        cleanup();
                        resolve();
                    };
                    const onClose = () => {
                        aborted = true;
                        cleanup();
                        resolve();
                    };
                    res.once('drain', onDrain);
                    res.once('close', onClose);
                });
            }
        }
        if (!aborted) res.end();
    } catch (error) {
        if (res.headersSent) {
            res.destroy(error);
        } else {
            ['Content-Type', 'Content-Disposition', 'Content-Length', 'Content-Range', 'Accept-Ranges'].forEach(header => res.removeHeader(header));
            throw error;
        }
    }
}

// ফোল্ডার ও ফাইল লিস্ট লোড
app.get('/api/files', async (req, res) => {
    try {
        const user = activeUsers[getUserId(req, res)];
        const telegramClient = await requireTelegramClient(req, res);
        if (!telegramClient) return;

        const dbState = await getDriveDb(telegramClient, user.phone);
        const offsetId = req.query.offsetId === undefined ? 0 : Number(req.query.offsetId);
        const messages = await telegramClient.getMessages('me', { limit: 100, offsetId });

        const files = messages.map(msg => {
            if (msg.message && msg.message.startsWith('#TELEDRIVE_DB')) return null;
            const info = getMediaInfo(msg);
            if (!info) return null;
            const fileId = `tg-${msg.id}`;
            return {
                file_id: fileId,
                name: dbState.data.customNames[fileId] || info.name,
                originalName: info.name,
                size: info.size,
                type: info.type,
                starred: dbState.data.starred.includes(fileId),
                trashed: Boolean(dbState.data.trashed[fileId]),
                trashedAt: dbState.data.trashed[fileId]?.trashedAt || null,
                hasThumb: info.hasThumb || info.type.startsWith('image/'),
                date: msg.date ? new Date(msg.date * 1000).toISOString() : new Date().toISOString(),
                message_id: msg.id,
                folderId: dbState.data.fileFolders[fileId] || null
            };
        }).filter(Boolean);

        res.json({
            success: true,
            files,
            folders: getDisplayFolders(dbState),
            trashedFolders: dbState.data.folders
                .filter(folder => dbState.data.trashed[folder.id])
                .map(folder => ({
                    ...folder,
                    name: dbState.data.customNames[folder.id] || folder.name,
                    trashedAt: dbState.data.trashed[folder.id].trashedAt
                })),
            nextOffsetId: messages.length === 100 ? messages[messages.length - 1].id : null
        });
    } catch (error) {
        res.status(500).json({ success: false, message: `ফাইল লোড করা যায়নি: ${error.message}` });
    }
});

// ফাইল স্থায়ীভাবে ডিলিট (Telegram Saved Messages + Folder DB + Cached Thumb)
app.delete('/api/files/:fileId', async (req, res) => {
    try {
        const user = activeUsers[getUserId(req, res)];
        const telegramClient = await requireTelegramClient(req, res);
        if (!telegramClient) return;

        const telegramId = /^tg-(\d+)$/.exec(req.params.fileId);
        if (!telegramId) return res.status(400).json({ success: false, message: 'Invalid file ID.' });

        const messageId = Number(telegramId[1]);
        await telegramClient.deleteMessages('me', [messageId], { revoke: true });

        const dbState = await getDriveDb(telegramClient, user.phone);
        let metadataChanged = false;
        if (dbState.data.fileFolders[req.params.fileId]) {
            delete dbState.data.fileFolders[req.params.fileId];
            metadataChanged = true;
        }
        if (Object.prototype.hasOwnProperty.call(dbState.data.customNames, req.params.fileId)) {
            delete dbState.data.customNames[req.params.fileId];
            metadataChanged = true;
        }
        const remainingStars = dbState.data.starred.filter(id => id !== req.params.fileId);
        if (remainingStars.length !== dbState.data.starred.length) {
            dbState.data.starred = remainingStars;
            metadataChanged = true;
        }
        if (metadataChanged) await saveDriveDb(telegramClient, user.phone, dbState);

        const cachedThumb = path.join(THUMB_DIR, `${user.phone}_${messageId}.jpg`);
        fs.rm(cachedThumb, { force: true }, () => {});

        res.json({ success: true, message: 'ফাইলটি ডিলিট করা হয়েছে।' });
    } catch (error) {
        res.status(500).json({ success: false, message: `ডিলিট করা যায়নি: ${error.message}` });
    }
});

app.post('/api/files/rename', async (req, res) => {
    try {
        const user = activeUsers[getUserId(req, res)];
        const telegramClient = await requireTelegramClient(req, res);
        if (!telegramClient) return;

        const fileId = req.body && req.body.fileId;
        const name = req.body && typeof req.body.name === 'string' ? safeFileName(req.body.name.trim()) : '';
        if (!isValidFileId(fileId)) return res.status(400).json({ success: false, message: 'Invalid file ID.' });
        if (!isValidDisplayName(name)) return res.status(400).json({ success: false, message: 'Enter a valid name up to 255 characters.' });

        const [message] = await telegramClient.getMessages('me', { ids: [Number(fileId.slice(3))] });
        if (!message || !getMediaInfo(message)) return res.status(404).json({ success: false, message: 'File not found.' });

        const dbState = await getDriveDb(telegramClient, user.phone);
        dbState.data.customNames[fileId] = name;
        await saveDriveDb(telegramClient, user.phone, dbState);
        res.json({ success: true, name });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.post('/api/files/star', async (req, res) => {
    try {
        const user = activeUsers[getUserId(req, res)];
        const telegramClient = await requireTelegramClient(req, res);
        if (!telegramClient) return;

        const fileId = req.body && req.body.fileId;
        if (!isValidFileId(fileId)) return res.status(400).json({ success: false, message: 'Invalid file ID.' });

        const [message] = await telegramClient.getMessages('me', { ids: [Number(fileId.slice(3))] });
        if (!message || !getMediaInfo(message)) return res.status(404).json({ success: false, message: 'File not found.' });

        const dbState = await getDriveDb(telegramClient, user.phone);
        const isStarred = dbState.data.starred.includes(fileId);
        dbState.data.starred = isStarred
            ? dbState.data.starred.filter(id => id !== fileId)
            : [...dbState.data.starred, fileId];
        await saveDriveDb(telegramClient, user.phone, dbState);
        res.json({ success: true, starred: !isStarred });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.post('/api/files/trash', async (req, res) => {
    try {
        const user = activeUsers[getUserId(req, res)];
        const telegramClient = await requireTelegramClient(req, res);
        if (!telegramClient) return;

        const requestedFileIds = req.body && req.body.fileIds;
        const fileIds = Array.isArray(requestedFileIds) ? requestedFileIds : [req.body && req.body.fileId];
        const validIds = [...new Set(fileIds)].filter(isValidFileId);
        if (!validIds.length) return res.status(400).json({ success: false, message: 'Select valid files to move to Trash.' });

        const dbState = await getDriveDb(telegramClient, user.phone);
        const trashedAt = new Date().toISOString();
        validIds.forEach(fileId => {
            dbState.data.trashed[fileId] = { kind: 'file', trashedAt };
        });
        await saveDriveDb(telegramClient, user.phone, dbState);
        res.json({ success: true, trashed: validIds });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.post('/api/files/restore', async (req, res) => {
    try {
        const user = activeUsers[getUserId(req, res)];
        const telegramClient = await requireTelegramClient(req, res);
        if (!telegramClient) return;

        const requestedFileIds = req.body && req.body.fileIds;
        const fileIds = Array.isArray(requestedFileIds) ? requestedFileIds : [req.body && req.body.fileId];
        const validIds = [...new Set(fileIds)].filter(isValidFileId);
        if (!validIds.length) return res.status(400).json({ success: false, message: 'Select valid files to restore.' });

        const dbState = await getDriveDb(telegramClient, user.phone);
        validIds.forEach(fileId => delete dbState.data.trashed[fileId]);
        await saveDriveDb(telegramClient, user.phone, dbState);
        res.json({ success: true, restored: validIds });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.post('/api/trash/empty', async (req, res) => {
    try {
        const user = activeUsers[getUserId(req, res)];
        const telegramClient = await requireTelegramClient(req, res);
        if (!telegramClient) return;

        const dbState = await getDriveDb(telegramClient, user.phone);
        const trashedEntries = dbState.data.trashed || {};
        const trashedIds = Object.keys(trashedEntries);
        const fileIds = trashedIds.filter(isValidFileId);
        const folderIds = trashedIds.filter(isValidFolderId);

        for (let offset = 0; offset < fileIds.length; offset += 100) {
            const batch = fileIds.slice(offset, offset + 100).map(id => Number(id.slice(3)));
            if (batch.length) await telegramClient.deleteMessages('me', batch, { revoke: true });
        }

        fileIds.forEach(fileId => {
            delete dbState.data.fileFolders[fileId];
            delete dbState.data.customNames[fileId];
            dbState.data.starred = dbState.data.starred.filter(id => id !== fileId);
            fs.rm(path.join(THUMB_DIR, `${user.phone}_${fileId.slice(3)}.jpg`), { force: true }, () => {});
        });

        const removedFolderIds = new Set(folderIds);
        let foundDescendant;
        do {
            foundDescendant = false;
            dbState.data.folders.forEach(folder => {
                if (removedFolderIds.has(folder.parentId) && !removedFolderIds.has(folder.id)) {
                    removedFolderIds.add(folder.id);
                    foundDescendant = true;
                }
            });
        } while (foundDescendant);
        dbState.data.folders = dbState.data.folders.filter(folder => !removedFolderIds.has(folder.id));
        removedFolderIds.forEach(folderId => {
            delete dbState.data.customNames[folderId];
            dbState.data.starred = dbState.data.starred.filter(id => id !== folderId);
        });
        Object.keys(dbState.data.fileFolders).forEach(fileId => {
            if (removedFolderIds.has(dbState.data.fileFolders[fileId])) delete dbState.data.fileFolders[fileId];
        });

        dbState.data.trashed = {};
        await saveDriveDb(telegramClient, user.phone, dbState);
        res.json({ success: true, deleted: trashedIds.length });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.post('/api/files/bulk-delete', async (req, res) => {
    try {
        const user = activeUsers[getUserId(req, res)];
        const telegramClient = await requireTelegramClient(req, res);
        if (!telegramClient) return;

        const requestedFileIds = req.body && req.body.fileIds;
        if (!Array.isArray(requestedFileIds) || requestedFileIds.length === 0 || requestedFileIds.some(id => !isValidFileId(id))) {
            return res.status(400).json({ success: false, message: 'Select valid files to delete.' });
        }
        const fileIds = [...new Set(requestedFileIds)];
        if (fileIds.length > 1000) return res.status(400).json({ success: false, message: 'Delete at most 1,000 files at a time.' });

        const messageIds = fileIds.map(id => Number(id.slice(3)));
        const dbState = await getDriveDb(telegramClient, user.phone);
        const deletedFileIds = [];
        try {
            for (let offset = 0; offset < messageIds.length; offset += 100) {
                const batch = messageIds.slice(offset, offset + 100);
                await telegramClient.deleteMessages('me', batch, { revoke: true });
                deletedFileIds.push(...batch.map(id => `tg-${id}`));
            }
        } catch (error) {
            if (deletedFileIds.length) {
                deletedFileIds.forEach(fileId => {
                    delete dbState.data.fileFolders[fileId];
                    delete dbState.data.customNames[fileId];
                });
                dbState.data.starred = dbState.data.starred.filter(id => !deletedFileIds.includes(id));
                await saveDriveDb(telegramClient, user.phone, dbState);
                deletedFileIds.forEach(fileId => {
                    const messageId = Number(fileId.slice(3));
                    fs.rm(path.join(THUMB_DIR, `${user.phone}_${messageId}.jpg`), { force: true }, () => {});
                });
            }
            throw error;
        }

        deletedFileIds.forEach(fileId => {
            delete dbState.data.fileFolders[fileId];
            delete dbState.data.customNames[fileId];
        });
        dbState.data.starred = dbState.data.starred.filter(id => !deletedFileIds.includes(id));
        await saveDriveDb(telegramClient, user.phone, dbState);
        messageIds.forEach(messageId => fs.rm(path.join(THUMB_DIR, `${user.phone}_${messageId}.jpg`), { force: true }, () => {}));
        res.json({ success: true, deleted: fileIds.length });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// নতুন ফোল্ডার তৈরি
app.post('/api/folders', async (req, res) => {
    try {
        const user = activeUsers[getUserId(req, res)];
        const telegramClient = await requireTelegramClient(req, res);
        if (!telegramClient) return;

        const { name, parentId } = req.body || {};
        if (typeof name !== 'string' || !name.trim()) return res.status(400).json({ success: false, message: 'ফোল্ডারের নাম দিন' });
        if (parentId !== undefined && parentId !== null && parentId !== '' && !isValidFolderId(parentId)) {
            return res.status(400).json({ success: false, message: 'Invalid parent folder ID.' });
        }

        const dbState = await getDriveDb(telegramClient, user.phone);
        if (parentId && !dbState.data.folders.some(folder => folder.id === parentId)) {
            return res.status(404).json({ success: false, message: 'Parent folder not found.' });
        }
        const newFolder = {
            id: `fld-${randomUUID().slice(0, 8)}`,
            name: name.trim(),
            parentId: parentId || null,
            createdAt: new Date().toISOString()
        };

        dbState.data.folders.push(newFolder);
        try {
            await saveDriveDb(telegramClient, user.phone, dbState);
        } catch (error) {
            console.error('saveDriveDb failed in POST /api/folders:', error);
        }
        res.json({ success: true, folder: newFolder, folders: getDisplayFolders(dbState) });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.post('/api/folders/rename', async (req, res) => {
    try {
        const user = activeUsers[getUserId(req, res)];
        const telegramClient = await requireTelegramClient(req, res);
        if (!telegramClient) return;

        const folderId = req.body && req.body.folderId;
        const name = req.body && typeof req.body.name === 'string' ? req.body.name.trim() : '';
        if (!isValidFolderId(folderId)) return res.status(400).json({ success: false, message: 'Invalid folder ID.' });
        if (!isValidDisplayName(name)) return res.status(400).json({ success: false, message: 'Enter a valid name up to 255 characters.' });

        const dbState = await getDriveDb(telegramClient, user.phone);
        if (!dbState.data.folders.some(folder => folder.id === folderId)) {
            return res.status(404).json({ success: false, message: 'Folder not found.' });
        }
        dbState.data.customNames[folderId] = name;
        await saveDriveDb(telegramClient, user.phone, dbState);
        res.json({ success: true, folders: getDisplayFolders(dbState) });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.post('/api/folders/star', async (req, res) => {
    try {
        const user = activeUsers[getUserId(req, res)];
        const telegramClient = await requireTelegramClient(req, res);
        if (!telegramClient) return;

        const folderId = req.body && req.body.folderId;
        if (!isValidFolderId(folderId)) return res.status(400).json({ success: false, message: 'Invalid folder ID.' });
        const dbState = await getDriveDb(telegramClient, user.phone);
        if (!dbState.data.folders.some(folder => folder.id === folderId)) {
            return res.status(404).json({ success: false, message: 'Folder not found.' });
        }

        const isStarred = dbState.data.starred.includes(folderId);
        dbState.data.starred = isStarred
            ? dbState.data.starred.filter(id => id !== folderId)
            : [...dbState.data.starred, folderId];
        await saveDriveDb(telegramClient, user.phone, dbState);
        res.json({ success: true, starred: !isStarred });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// Restore a trashed folder
app.post('/api/folders/restore', async (req, res) => {
    try {
        const user = activeUsers[getUserId(req, res)];
        const telegramClient = await requireTelegramClient(req, res);
        if (!telegramClient) return;
        const { folderId } = req.body || {};
        if (!isValidFolderId(folderId)) return res.status(400).json({ success: false, message: 'Invalid folder ID.' });
        const dbState = await getDriveDb(telegramClient, user.phone);
        delete dbState.data.trashed[folderId];
        await saveDriveDb(telegramClient, user.phone, dbState);
        res.json({ success: true, folders: getDisplayFolders(dbState) });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// ফোল্ডার ডিলিট
app.delete('/api/folders/:folderId', async (req, res) => {
    try {
        const user = activeUsers[getUserId(req, res)];
        const telegramClient = await requireTelegramClient(req, res);
        if (!telegramClient) return;

        const { folderId } = req.params;
        const dbState = await getDriveDb(telegramClient, user.phone);
        if (!isValidFolderId(folderId)) return res.status(400).json({ success: false, message: 'Invalid folder ID.' });

        const removedFolderIds = new Set([folderId]);
        let foundDescendant;
        do {
            foundDescendant = false;
            dbState.data.folders.forEach(folder => {
                if (removedFolderIds.has(folder.parentId) && !removedFolderIds.has(folder.id)) {
                    removedFolderIds.add(folder.id);
                    foundDescendant = true;
                }
            });
        } while (foundDescendant);
        const trashedAt = new Date().toISOString();
        removedFolderIds.forEach(id => {
            dbState.data.trashed[id] = { kind: 'folder', trashedAt };
        });
        Object.keys(dbState.data.fileFolders).forEach(fId => {
            if (removedFolderIds.has(dbState.data.fileFolders[fId])) {
                dbState.data.trashed[fId] = { kind: 'file', trashedAt };
            }
        });

        await saveDriveDb(telegramClient, user.phone, dbState);
        res.json({ success: true, folders: getDisplayFolders(dbState) });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// ফাইল ফোল্ডারে Move করা
app.post('/api/files/move', async (req, res) => {
    try {
        const user = activeUsers[getUserId(req, res)];
        const telegramClient = await requireTelegramClient(req, res);
        if (!telegramClient) return;

        const { fileId, fileIds, folderId } = req.body || {};
        const idsToMove = Array.isArray(fileIds) ? fileIds : [fileId];
        if (idsToMove.length === 0 || idsToMove.length > 1000 || idsToMove.some(id => !isValidFileId(id))) {
            return res.status(400).json({ success: false, message: 'Select between 1 and 1,000 valid files.' });
        }
        if (folderId !== undefined && folderId !== null && folderId !== '' && !isValidFolderId(folderId)) {
            return res.status(400).json({ success: false, message: 'Invalid folder ID.' });
        }
        const dbState = await getDriveDb(telegramClient, user.phone);

        if (folderId) {
            if (!dbState.data.folders.some(folder => folder.id === folderId)) {
                return res.status(404).json({ success: false, message: 'Target folder not found.' });
            }
            idsToMove.forEach(id => { dbState.data.fileFolders[id] = folderId; });
        } else {
            idsToMove.forEach(id => { delete dbState.data.fileFolders[id]; });
        }

        await saveDriveDb(telegramClient, user.phone, dbState);
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// থাম্বনেইল এন্ডপয়েন্ট
app.get('/api/files/:fileId/thumb', async (req, res) => {
    try {
        const user = activeUsers[getUserId(req, res)];
        const telegramClient = await requireTelegramClient(req, res);
        if (!telegramClient) return;

        const telegramId = /^tg-(\d+)$/.exec(req.params.fileId);
        if (!telegramId) return res.status(404).end();

        const messageId = Number(telegramId[1]);
        const cachedThumb = path.join(THUMB_DIR, `${user.phone}_${messageId}.jpg`);

        if (fs.existsSync(cachedThumb)) {
            res.setHeader('Content-Type', 'image/jpeg');
            res.setHeader('Cache-Control', 'public, max-age=86400');
            return res.sendFile(cachedThumb);
        }

        const [message] = await telegramClient.getMessages('me', { ids: [messageId] });
        if (!message || !message.media) return res.status(404).end();

        const buffer = await telegramClient.downloadMedia(message, { thumb: 1 });
        if (buffer && buffer.length > 0) {
            fs.writeFileSync(cachedThumb, buffer);
            res.setHeader('Content-Type', 'image/jpeg');
            res.setHeader('Cache-Control', 'public, max-age=86400');
            return res.send(buffer);
        }

        const info = getMediaInfo(message);
        if (info && info.type.startsWith('image/') && info.size < 5 * 1024 * 1024) {
            const fullBuffer = await telegramClient.downloadMedia(message, {});
            if (fullBuffer && fullBuffer.length > 0) {
                fs.writeFileSync(cachedThumb, fullBuffer);
                res.setHeader('Content-Type', info.type);
                return res.send(fullBuffer);
            }
        }
        res.status(404).end();
    } catch {
        res.status(404).end();
    }
});

// ফাইল আপলোড
app.post('/upload', async (req, res) => {
    let filePath;
    try {
        const user = activeUsers[getUserId(req, res)];
        const telegramClient = await requireTelegramClient(req, res);
        if (!telegramClient) return;
        if (!req.files || !req.files.file) return res.status(400).json({ success: false, message: 'কোনো ফাইল পাওয়া যায়নি!' });

        const requestedFolderId = req.body && req.body.folderId;
        if (requestedFolderId && !isValidFolderId(requestedFolderId)) {
            return res.status(400).json({ success: false, message: 'Invalid folder ID.' });
        }
        const folderId = requestedFolderId || null;
        const dbState = folderId ? await getDriveDb(telegramClient, user.phone) : null;
        if (folderId && !dbState.data.folders.some(folder => folder.id === folderId)) {
            return res.status(404).json({ success: false, message: 'Target folder not found.' });
        }
        const uploadedFile = req.files.file;
        const id = randomUUID();
        const name = safeFileName(uploadedFile.name);
        filePath = path.join(UPLOAD_DIR, id, name);
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        await uploadedFile.mv(filePath);

        const uploadWorkers = Number(uploadedFile.size) > 10 * 1024 * 1024 ? 8 : 4;
        if (!telegramClient.connected) {
            await telegramClient.connect();
        }
        const sentMessage = await telegramClient.sendFile('me', {
            file: filePath,
            fileName: name,
            supportsStreaming: true,
            forceDocument: true,
            workers: uploadWorkers
        });
        const message = Array.isArray(sentMessage) ? sentMessage[0] : sentMessage;
        if (!message || !message.id) throw new Error('Failed to get message ID from Telegram');

        if (folderId) {
            dbState.data.fileFolders[`tg-${message.id}`] = folderId;
            queueDriveDbSave(telegramClient, user.phone, dbState);
        }

        fs.rm(path.dirname(filePath), { recursive: true, force: true }, () => {});
        return res.json({ success: true, message: 'ফাইল আপলোড হয়েছে।' });
    } catch (error) {
        if (filePath) fs.rm(path.dirname(filePath), { recursive: true, force: true }, () => {});
        return res.status(500).json({ success: false, message: error.message });
    }
});

// ফাইল কন্টেন্ট ও ডাউনলোড
app.get('/api/files/:fileId/content', async (req, res) => {
    const download = req.query.download === '1';
    try {
        const telegramId = /^tg-(\d+)$/.exec(req.params.fileId);
        if (!telegramId) return res.status(400).json({ success: false, message: 'Invalid file ID.' });

        const telegramClient = await requireTelegramClient(req, res);
        if (!telegramClient) return;

        const messageId = Number(telegramId[1]);
        const [message] = await telegramClient.getMessages('me', { ids: [messageId] });
        const info = message && getMediaInfo(message);
        if (!message || !info) return res.status(404).json({ success: false, message: 'Telegram file not found.' });

        await streamTelegramMedia(req, res, telegramClient, message, info, download);
    } catch (error) {
        if (!res.headersSent) res.status(500).json({ success: false, message: error.message });
    }
});

// পাবলিক শেয়ার লিংক তৈরি
app.post('/api/share', (req, res) => {
    const user = activeUsers[getUserId(req, res)];
    if (!user || !user.isLoggedIn) return res.status(401).json({ success: false, message: 'Unauthorized' });

    const { fileId, fileName, fileSize, fileType } = req.body || {};
    if (!isValidFileId(fileId)) return res.status(400).json({ success: false, message: 'Invalid File ID' });

    const token = encryptToken({
        phone: user.phone,
        msgId: Number(fileId.slice(3)),
        name: fileName || 'Shared File',
        size: fileSize || 0,
        type: fileType || 'application/octet-stream'
    });

    const shareUrl = `${req.protocol}://${req.get('host')}/s/${token}`;
    res.json({ success: true, shareUrl, token });
});

app.post('/api/share-folder', async (req, res) => {
    try {
        const user = activeUsers[getUserId(req, res)];
        if (!user || !user.isLoggedIn) return res.status(401).json({ success: false, message: 'Unauthorized' });

        const folderId = req.body && req.body.folderId;
        if (!isValidFolderId(folderId)) return res.status(400).json({ success: false, message: 'Invalid folder ID.' });
        const telegramClient = await requireTelegramClient(req, res);
        if (!telegramClient) return;

        const dbState = await getDriveDb(telegramClient, user.phone);
        const folder = dbState.data.folders.find(item => item.id === folderId);
        if (!folder) return res.status(404).json({ success: false, message: 'Folder not found.' });

        const folderName = dbState.data.customNames[folderId] || folder.name;
        const token = encryptToken({
            type: 'folder',
            phone: user.phone,
            rootFolderId: folderId,
            folderName
        });
        const shareUrl = `${req.protocol}://${req.get('host')}/f/${token}`;
        res.json({ success: true, shareUrl });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.get('/f/:token/data', async (req, res) => {
    try {
        const item = decryptFolderToken(req.params.token);
        if (!item || item.type !== 'folder' || !isValidFolderId(item.rootFolderId) || !item.phone) {
            return res.status(404).json({ success: false, message: 'Invalid folder share link.' });
        }

        const telegramClient = await getClientForPhone(item.phone);
        if (!telegramClient) return res.status(503).json({ success: false, message: 'Owner session offline.' });

        const dbState = await getDriveDb(telegramClient, item.phone);
        const hasSubFolderId = Object.prototype.hasOwnProperty.call(req.query, 'subFolderId');
        const activeFolderId = hasSubFolderId ? req.query.subFolderId : item.rootFolderId;
        if (!isValidFolderId(activeFolderId) || !isDescendantOrSelf(dbState.data.folders, activeFolderId, item.rootFolderId)) {
            return res.status(403).json({ success: false, message: 'Access denied: outside shared folder scope' });
        }

        const rootFolder = dbState.data.folders.find(folder => folder.id === item.rootFolderId);
        const activeFolder = dbState.data.folders.find(folder => folder.id === activeFolderId);
        if (!rootFolder || !activeFolder) {
            return res.status(404).json({ success: false, message: 'Shared folder not found.' });
        }

        const folders = getDisplayFolders(dbState)
            .filter(folder => folder.parentId === activeFolderId)
            .map(({ id, name, createdAt }) => ({ id, name, createdAt }));
        const fileEntries = Object.entries(dbState.data.fileFolders)
            .filter(([fileId, folderId]) => folderId === activeFolderId && isValidFileId(fileId));
        const files = [];

        for (let offset = 0; offset < fileEntries.length; offset += 100) {
            const batch = fileEntries.slice(offset, offset + 100);
            const messageIds = batch.map(([fileId]) => Number(fileId.slice(3)));
            const messages = await telegramClient.getMessages('me', { ids: messageIds });
            for (const message of messages) {
                if (!message) continue;
                const info = getMediaInfo(message);
                if (!info) continue;
                const fileId = `tg-${message.id}`;
                files.push({
                    file_id: fileId,
                    name: dbState.data.customNames[fileId] || info.name,
                    size: info.size,
                    type: info.type,
                    hasThumb: info.hasThumb || info.type.startsWith('image/'),
                    date: message.date ? new Date(message.date * 1000).toISOString() : new Date().toISOString()
                });
            }
        }

        res.json({
            success: true,
            folder: { id: activeFolder.id, name: dbState.data.customNames[activeFolder.id] || activeFolder.name },
            folders,
            files
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.get('/f/:token/file/:fileId', async (req, res) => {
    const download = req.query.download === '1';
    try {
        const item = decryptFolderToken(req.params.token);
        if (!item || item.type !== 'folder' || !isValidFolderId(item.rootFolderId) || !item.phone) {
            return res.status(404).send('Invalid folder share link.');
        }

        const telegramClient = await getClientForPhone(item.phone);
        if (!telegramClient) return res.status(503).send('Owner session offline.');

        const dbState = await getDriveDb(telegramClient, item.phone);
        const fileFolderId = dbState.data.fileFolders[req.params.fileId];
        if (!fileFolderId || !isValidFolderId(fileFolderId) || !isDescendantOrSelf(dbState.data.folders, fileFolderId, item.rootFolderId)) {
            return res.status(403).send('Access denied: file does not belong to shared folder');
        }
        if (!dbState.data.folders.some(folder => folder.id === item.rootFolderId)) {
            return res.status(404).send('Shared folder not found.');
        }

        const telegramId = /^tg-(\d+)$/.exec(req.params.fileId);
        if (!telegramId) return res.status(404).send('File not found.');
        const [message] = await telegramClient.getMessages('me', { ids: [Number(telegramId[1])] });
        const info = message && getMediaInfo(message);
        if (!message || !info) return res.status(404).send('File not found.');

        await streamTelegramMedia(req, res, telegramClient, message, info, download);
    } catch (error) {
        if (!res.headersSent) res.status(500).send(error.message);
    }
});

app.get('/f/:token', (req, res) => {
    const item = decryptFolderToken(req.params.token);
    if (!item || item.type !== 'folder' || !isValidFolderId(item.rootFolderId)) {
        return res.status(404).send('Invalid folder share link.');
    }

    const folderName = String(item.folderName || 'Shared Folder');
    const encodedToken = encodeURIComponent(req.params.token);
    const config = safeScriptJson({
        rootFolderId: item.rootFolderId,
        folderName,
        dataUrl: `/f/${encodedToken}/data`,
        fileBaseUrl: `/f/${encodedToken}/file/`
    });

    res.send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="color-scheme" content="dark">
  <title>${escapeHtml(folderName)} - TeleDrive Share</title>
  <link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.4.0/css/all.min.css">
  <link rel="stylesheet" href="https://cdn.plyr.io/3.7.8/plyr.css">
  <script src="https://cdn.plyr.io/3.7.8/plyr.polyfilled.js"></script>
  <script src="https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js"></script>
  <style>
    :root { color-scheme:dark; --blue:#0a84ff; --bg:#090d18; --panel:#121a2b; --text:#f4f7fb; --muted:#9ca8ba; --border:rgba(255,255,255,.1); --plyr-color-main:var(--blue); }
    * { box-sizing:border-box; }
    body { margin:0; min-height:100vh; padding:clamp(1rem,4vw,3rem); color:var(--text); font-family:Inter,system-ui,-apple-system,sans-serif; background:radial-gradient(ellipse at 12% 0%,rgba(10,132,255,.16),transparent 40%),var(--bg); }
    .viewer { width:min(1120px,100%); margin:0 auto; }
    .brand { display:flex; align-items:center; gap:.65rem; margin-bottom:1.2rem; color:#dce9fb; font-weight:700; letter-spacing:.02em; }
    .brand-mark { width:36px; height:36px; display:grid; place-items:center; border-radius:12px; color:white; background:linear-gradient(135deg,#0a84ff,#5e5ce6); }
    .panel { overflow:hidden; border:1px solid var(--border); border-radius:22px; background:linear-gradient(150deg,rgba(23,32,51,.97),rgba(14,20,34,.97)); box-shadow:0 24px 70px rgba(0,0,0,.38); }
    .header { padding:clamp(1.2rem,4vw,2rem); border-bottom:1px solid var(--border); }
    .eyebrow { margin:0 0 .55rem; color:#75b9ff; font-size:.75rem; text-transform:uppercase; letter-spacing:.12em; font-weight:700; }
    h1 { margin:0; font-size:clamp(1.25rem,3vw,1.9rem); overflow-wrap:anywhere; }
    .header-copy { margin:.6rem 0 0; color:var(--muted); }
    .breadcrumbs { display:flex; flex-wrap:wrap; align-items:center; gap:.45rem; min-height:52px; padding:.7rem clamp(1rem,3vw,2rem); border-bottom:1px solid var(--border); }
    .crumb { border:0; padding:.35rem .5rem; border-radius:7px; color:#c8d7eb; background:transparent; font:inherit; cursor:pointer; }
    .crumb:hover,.crumb[aria-current="page"] { color:#fff; background:rgba(10,132,255,.16); }
    .crumb-separator { color:#738199; }
    .body { padding:clamp(1rem,3vw,2rem); }
    .section-heading { display:flex; justify-content:space-between; align-items:center; gap:1rem; margin:0 0 1rem; }
    .section-heading h2 { margin:0; font-size:1rem; }
    .status { color:var(--muted); font-size:.9rem; }
    .folder-grid,.file-grid { display:grid; grid-template-columns:repeat(auto-fill,minmax(min(230px,100%),1fr)); gap:.8rem; }
    .folder-card,.file-card { min-width:0; border:1px solid var(--border); border-radius:13px; background:rgba(255,255,255,.035); }
    .folder-card { display:flex; align-items:center; gap:.8rem; padding:1rem; text-align:left; color:var(--text); cursor:pointer; }
    .folder-card:hover,.file-card:hover { border-color:rgba(10,132,255,.48); background:rgba(10,132,255,.07); }
    .folder-card i { color:#ffd60a; font-size:1.2rem; }
    .folder-card span,.file-name { min-width:0; overflow-wrap:anywhere; }
    .file-card { display:flex; flex-direction:column; gap:.65rem; padding:1rem; }
    .file-heading { display:flex; align-items:flex-start; gap:.65rem; }
    .file-heading i { color:#75b9ff; margin-top:.15rem; }
    .file-name { margin:0; font-weight:650; }
    .file-meta { color:var(--muted); font-size:.8rem; overflow-wrap:anywhere; }
    .file-actions { display:flex; gap:.5rem; margin-top:auto; }
    .button { min-height:40px; flex:1; display:inline-flex; align-items:center; justify-content:center; gap:.45rem; border:1px solid var(--border); border-radius:9px; padding:.55rem .7rem; color:var(--text); text-decoration:none; font:600 .85rem system-ui; cursor:pointer; background:rgba(255,255,255,.06); }
    .button:hover { border-color:rgba(10,132,255,.7); background:rgba(10,132,255,.13); }
    .button.primary { border:0; background:linear-gradient(135deg,#0a84ff,#5e5ce6); }
    .empty { grid-column:1/-1; padding:2rem; border:1px dashed var(--border); border-radius:13px; color:var(--muted); text-align:center; }
    .modal[hidden] { display:none; }
    .modal { position:fixed; z-index:20; inset:0; display:grid; place-items:center; padding:1rem; background:rgba(0,0,0,.76); }
    .modal-card { width:min(900px,100%); max-height:92vh; display:flex; flex-direction:column; overflow:hidden; border:1px solid var(--border); border-radius:18px; background:#101827; box-shadow:0 24px 70px rgba(0,0,0,.5); }
    .modal-header { display:flex; align-items:center; gap:1rem; padding:.9rem 1rem; border-bottom:1px solid var(--border); }
    .modal-header h2 { flex:1; min-width:0; margin:0; font-size:1rem; overflow-wrap:anywhere; }
    .close-button { width:40px; height:40px; border:0; border-radius:9px; color:var(--text); background:rgba(255,255,255,.08); cursor:pointer; }
    .preview-content { min-height:120px; max-height:74vh; overflow:auto; display:grid; place-items:center; padding:1rem; }
    .preview-content > img { max-width:100%; max-height:68vh; object-fit:contain; }
    .preview-content > video,.preview-content > .plyr { width:100%; max-height:68vh; }
    .preview-content audio { width:min(700px,100%); }
    .pdf-pages { width:100%; display:flex; flex-direction:column; align-items:center; gap:.7rem; }
    .pdf-pages canvas { max-width:100%; height:auto; background:#fff; }
    .code-panel { width:100%; max-height:68vh; overflow:auto; border:1px solid var(--border); border-radius:10px; background:#050811; }
    .code-panel pre { margin:0; padding:1rem; color:#e6edf3; white-space:pre-wrap; overflow-wrap:anywhere; font:.85rem/1.6 ui-monospace,SFMono-Regular,Consolas,monospace; }
    .modal-footer { display:flex; justify-content:flex-end; padding:.8rem 1rem; border-top:1px solid var(--border); }
    @media(max-width:540px) { body { padding:.8rem; } .folder-grid,.file-grid { grid-template-columns:1fr; } .modal { padding:.5rem; } }
  </style>
</head>
<body>
  <main class="viewer">
    <div class="brand"><span class="brand-mark"><i class="fas fa-cloud"></i></span> TeleDrive Public Folder</div>
    <section class="panel">
      <header class="header">
        <p class="eyebrow">Shared folder</p>
        <h1>Shared Folder: ${escapeHtml(folderName)}</h1>
        <p class="header-copy">Browse and preview files shared from this folder.</p>
      </header>
      <nav class="breadcrumbs" id="breadcrumbs" aria-label="Folder path"></nav>
      <div class="body">
        <div class="section-heading"><h2 id="currentFolderName"></h2><span class="status" id="status" aria-live="polite"></span></div>
        <div class="folder-grid" id="folders"></div>
        <div class="file-grid" id="files"></div>
      </div>
    </section>
  </main>
  <div class="modal" id="previewModal" hidden>
    <section class="modal-card" role="dialog" aria-modal="true" aria-labelledby="previewTitle">
      <header class="modal-header"><h2 id="previewTitle"></h2><button class="close-button" id="closePreview" type="button" aria-label="Close preview"><i class="fas fa-xmark"></i></button></header>
      <div class="preview-content" id="previewContent"></div>
      <footer class="modal-footer"><a class="button primary" id="previewDownload"><i class="fas fa-download"></i> Download File</a></footer>
    </section>
  </div>
  <script>
    const share = ${config};
    const breadcrumbs = document.getElementById('breadcrumbs');
    const foldersElement = document.getElementById('folders');
    const filesElement = document.getElementById('files');
    const statusElement = document.getElementById('status');
    const modal = document.getElementById('previewModal');
    const previewContent = document.getElementById('previewContent');
    let trail = [{ id: share.rootFolderId, name: share.folderName }];
    let loadSequence = 0;
    let previewSequence = 0;
    let activePlayer = null;

    function formatBytes(bytes) {
      if (!bytes) return 'Size unavailable';
      const units = ['B', 'KB', 'MB', 'GB'];
      const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
      return (bytes / Math.pow(1024, index)).toFixed(index ? 1 : 0) + ' ' + units[index];
    }

    function renderBreadcrumbs() {
      breadcrumbs.replaceChildren();
      trail.forEach((folder, index) => {
        if (index) {
          const separator = document.createElement('span');
          separator.className = 'crumb-separator';
          separator.textContent = '/';
          breadcrumbs.appendChild(separator);
        }
        const crumb = document.createElement('button');
        crumb.className = 'crumb';
        crumb.type = 'button';
        crumb.textContent = folder.name;
        if (index === trail.length - 1) crumb.setAttribute('aria-current', 'page');
        crumb.addEventListener('click', () => {
          if (index === trail.length - 1) return;
          trail = trail.slice(0, index + 1);
          loadFolder(folder.id);
        });
        breadcrumbs.appendChild(crumb);
      });
    }

    function makeEmpty(message) {
      const empty = document.createElement('div');
      empty.className = 'empty';
      empty.textContent = message;
      return empty;
    }

    async function loadFolder(folderId) {
      const sequence = ++loadSequence;
      statusElement.textContent = 'Loading…';
      foldersElement.replaceChildren();
      filesElement.replaceChildren();
      try {
        const url = share.dataUrl + '?subFolderId=' + encodeURIComponent(folderId);
        const response = await fetch(url);
        const data = await response.json();
        if (!response.ok || !data.success) throw new Error(data.message || 'Could not load this folder.');
        if (sequence !== loadSequence) return;

        document.getElementById('currentFolderName').textContent = data.folder.name;
        trail[trail.length - 1] = { id: data.folder.id, name: data.folder.name };
        renderBreadcrumbs();

        data.folders.forEach(folder => {
          const card = document.createElement('button');
          card.type = 'button';
          card.className = 'folder-card';
          const icon = document.createElement('i');
          icon.className = 'fas fa-folder';
          const name = document.createElement('span');
          name.textContent = folder.name;
          card.append(icon, name);
          card.addEventListener('click', () => {
            trail.push({ id: folder.id, name: folder.name });
            loadFolder(folder.id);
          });
          foldersElement.appendChild(card);
        });
        if (!data.folders.length) foldersElement.replaceChildren();
        if (!data.files.length) filesElement.appendChild(makeEmpty('No files in this folder.'));

        data.files.forEach(file => {
          const card = document.createElement('article');
          card.className = 'file-card';
          const heading = document.createElement('div');
          heading.className = 'file-heading';
          const icon = document.createElement('i');
          icon.className = 'fas ' + (file.type.startsWith('video/') ? 'fa-file-video' : file.type.startsWith('audio/') ? 'fa-file-audio' : file.type.startsWith('image/') ? 'fa-file-image' : file.type === 'application/pdf' ? 'fa-file-pdf' : 'fa-file-lines');
          const details = document.createElement('div');
          details.style.minWidth = '0';
          const name = document.createElement('p');
          name.className = 'file-name';
          name.textContent = file.name;
          const meta = document.createElement('div');
          meta.className = 'file-meta';
          meta.textContent = formatBytes(file.size) + ' · ' + file.type;
          details.append(name, meta);
          heading.append(icon, details);

          const actions = document.createElement('div');
          actions.className = 'file-actions';
          const previewButton = document.createElement('button');
          previewButton.className = 'button';
          previewButton.type = 'button';
          previewButton.innerHTML = '<i class="fas fa-eye"></i> Preview';
          previewButton.addEventListener('click', () => openPreview(file));
          const downloadLink = document.createElement('a');
          downloadLink.className = 'button primary';
          downloadLink.href = share.fileBaseUrl + encodeURIComponent(file.file_id) + '?download=1';
          downloadLink.innerHTML = '<i class="fas fa-download"></i> Download';
          actions.append(previewButton, downloadLink);
          card.append(heading, actions);
          filesElement.appendChild(card);
        });
        statusElement.textContent = data.folders.length + ' folder(s) · ' + data.files.length + ' file(s)';
      } catch (error) {
        if (sequence !== loadSequence) return;
        statusElement.textContent = error.message;
        foldersElement.replaceChildren();
        filesElement.replaceChildren(makeEmpty(error.message));
      }
    }

    function closePreview() {
      previewSequence++;
      if (activePlayer) {
        try { activePlayer.destroy(); } catch {}
        activePlayer = null;
      }
      previewContent.replaceChildren();
      modal.hidden = true;
    }

    async function openPreview(file) {
      const sequence = ++previewSequence;
      if (activePlayer) {
        try { activePlayer.destroy(); } catch {}
        activePlayer = null;
      }
      previewContent.replaceChildren();
      modal.hidden = false;
      document.getElementById('previewTitle').textContent = file.name;
      document.getElementById('previewDownload').href = share.fileBaseUrl + encodeURIComponent(file.file_id) + '?download=1';
      const contentUrl = share.fileBaseUrl + encodeURIComponent(file.file_id);
      const type = (file.type || '').toLowerCase();
      const extension = /\\.([^.]+)$/.exec(file.name);
      const ext = extension ? extension[1].toLowerCase() : '';
      const isCode = type.startsWith('text/') || type.includes('json') || type.includes('javascript') || type.includes('xml') ||
        /^(html?|css|js|jsx|ts|tsx|json|txt|md|py|kt|java|c|cpp|sh|yml|yaml|env|gitignore|sql|csv|log|ini|conf)$/.test(ext);

      try {
        if (type.startsWith('video/')) {
          const video = document.createElement('video');
          video.controls = true;
          video.playsInline = true;
          video.preload = 'metadata';
          video.src = contentUrl;
          previewContent.appendChild(video);
          if (window.Plyr) activePlayer = new Plyr(video, {
            controls: ['play-large', 'rewind', 'play', 'fast-forward', 'progress', 'current-time', 'duration', 'mute', 'volume', 'settings', 'pip', 'fullscreen'],
            settings: ['speed'],
            speed: { selected: 1, options: [0.5, 0.75, 1, 1.25, 1.5, 2] },
            seekTime: 10
          });
        } else if (type.startsWith('audio/')) {
          const audio = document.createElement('audio');
          audio.controls = true;
          audio.src = contentUrl;
          previewContent.appendChild(audio);
          if (window.Plyr) activePlayer = new Plyr(audio, {
            settings: ['speed'],
            speed: { selected: 1, options: [0.5, 0.75, 1, 1.25, 1.5, 2] }
          });
        } else if (type.startsWith('image/')) {
          const image = document.createElement('img');
          image.src = contentUrl;
          image.alt = file.name;
          previewContent.appendChild(image);
        } else if (type === 'application/pdf' || ext === 'pdf') {
          const response = await fetch(contentUrl);
          if (!response.ok) throw new Error('Could not load PDF preview.');
          const buffer = await response.arrayBuffer();
          if (!window.pdfjsLib) throw new Error('PDF.js is unavailable.');
          window.pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
          const pdf = await window.pdfjsLib.getDocument({ data: buffer }).promise;
          if (sequence !== previewSequence) return;
          const pages = document.createElement('div');
          pages.className = 'pdf-pages';
          previewContent.appendChild(pages);
          for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
            if (sequence !== previewSequence) return;
            const page = await pdf.getPage(pageNumber);
            const viewport = page.getViewport({ scale: 1.25 });
            const canvas = document.createElement('canvas');
            const context = canvas.getContext('2d');
            if (!context) throw new Error('Could not create PDF canvas.');
            canvas.width = viewport.width;
            canvas.height = viewport.height;
            pages.appendChild(canvas);
            await page.render({ canvasContext: context, viewport }).promise;
          }
        } else if (isCode) {
          if (file.size > 1024 * 1024) throw new Error('Text preview is limited to 1 MB.');
          const response = await fetch(contentUrl);
          if (!response.ok) throw new Error('Could not load text preview.');
          const contentLength = Number(response.headers.get('Content-Length'));
          if (contentLength > 1024 * 1024) throw new Error('Text preview is limited to 1 MB.');
          const text = await response.text();
          if (new TextEncoder().encode(text).length > 1024 * 1024) throw new Error('Text preview is limited to 1 MB.');
          if (sequence !== previewSequence) return;
          const panel = document.createElement('div');
          panel.className = 'code-panel';
          const pre = document.createElement('pre');
          pre.textContent = text;
          panel.appendChild(pre);
          const copyButton = document.createElement('button');
          copyButton.className = 'button';
          copyButton.type = 'button';
          copyButton.textContent = 'Copy Code';
          copyButton.addEventListener('click', async () => {
            try {
              await navigator.clipboard.writeText(text);
              statusElement.textContent = 'Code copied.';
            } catch (error) {
              statusElement.textContent = 'Could not copy code: ' + error.message;
            }
          });
          const container = document.createElement('div');
          container.style.cssText = 'width:100%;display:grid;gap:.6rem;';
          container.append(copyButton, panel);
          previewContent.appendChild(container);
        } else {
          previewContent.textContent = 'Preview is unavailable for this file type. Use Download File instead.';
        }
      } catch (error) {
        if (sequence === previewSequence) previewContent.textContent = error.message || 'Preview failed.';
      }
    }

    document.getElementById('closePreview').addEventListener('click', closePreview);
    modal.addEventListener('click', event => { if (event.target === modal) closePreview(); });
    document.addEventListener('keydown', event => { if (event.key === 'Escape' && !modal.hidden) closePreview(); });
    loadFolder(share.rootFolderId);
  </script>
</body>
</html>`);
});

// পাবলিক শেয়ার পেজ
app.get('/s/:token', (req, res) => {
    const item = decryptToken(req.params.token);
    if (!item || item.type === 'folder' || item.msgId === undefined || !Number.isSafeInteger(Number(item.msgId)) || Number(item.msgId) <= 0) {
        return res.status(404).send('<h2 style="font-family:sans-serif;text-align:center;margin-top:50px;">Invalid Share Link!</h2>');
    }

    const name = String(item.name || 'Shared File');
    const type = String(item.type || 'application/octet-stream').toLowerCase();
    const size = Number(item.size) || 0;
    const rawUrl = `/s/${encodeURIComponent(req.params.token)}/raw`;
    const isPdf = type === 'application/pdf' || /\.pdf$/i.test(name);
    const isText = type.startsWith('text/') || type.includes('json') || type.includes('javascript') || type.includes('xml') ||
        /\.(html?|css|js|jsx|ts|tsx|json|txt|md|py|kt|java|c|cpp|sh|yml|yaml|env|gitignore|sql|csv|log|ini|conf)$/i.test(name);
    const config = safeScriptJson({ name, type, size, rawUrl, isPdf, isText });
    let preview;
    if (type.startsWith('video/')) {
        preview = `<video id="sharedVideo" controls playsinline preload="metadata" src="${escapeHtml(rawUrl)}"></video>`;
    } else if (type.startsWith('audio/')) {
        preview = `<audio id="sharedAudio" controls preload="metadata" src="${escapeHtml(rawUrl)}"></audio>`;
    } else if (type.startsWith('image/')) {
        preview = `<img class="shared-image" src="${escapeHtml(rawUrl)}" alt="${escapeHtml(name)}">`;
    } else if (isPdf) {
        preview = '<div id="pdfViewer" class="document-viewer"><p class="loading">Loading PDF pages...</p></div>';
    } else if (isText) {
        preview = '<div id="textViewer" class="document-viewer"><p class="loading">Loading file content...</p></div>';
    } else {
        preview = '<div class="unsupported"><i class="fas fa-file-arrow-down"></i><p>Preview is unavailable for this file type.</p></div>';
    }

    res.send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="color-scheme" content="dark">
  <title>${escapeHtml(name)} - TeleDrive Share</title>
  <link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.4.0/css/all.min.css">
  <link rel="stylesheet" href="https://cdn.plyr.io/3.7.8/plyr.css">
  <script src="https://cdn.plyr.io/3.7.8/plyr.polyfilled.js"></script>
  <script src="https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js"></script>
  <style>
    :root { color-scheme:dark; --blue:#0a84ff; --bg:#090d18; --panel:#121a2b; --text:#f4f7fb; --muted:#9ca8ba; --border:rgba(255,255,255,.1); --plyr-color-main:var(--blue); }
    * { box-sizing:border-box; }
    body { margin:0; min-height:100vh; padding:clamp(1rem,4vw,3rem); color:var(--text); font-family:Inter,system-ui,-apple-system,sans-serif; background:radial-gradient(ellipse at 12% 0%,rgba(10,132,255,.16),transparent 40%),var(--bg); }
    .viewer { width:min(940px,100%); margin:0 auto; }
    .brand { display:flex; align-items:center; gap:.65rem; margin-bottom:1.2rem; color:#dce9fb; font-weight:700; letter-spacing:.02em; }
    .brand-mark { width:36px; height:36px; display:grid; place-items:center; border-radius:12px; color:white; background:linear-gradient(135deg,#0a84ff,#5e5ce6); }
    .card { overflow:hidden; border:1px solid var(--border); border-radius:22px; background:linear-gradient(150deg,rgba(23,32,51,.97),rgba(14,20,34,.97)); box-shadow:0 24px 70px rgba(0,0,0,.38); }
    .heading { padding:clamp(1.2rem,4vw,2rem); border-bottom:1px solid var(--border); }
    .eyebrow { margin:0 0 .55rem; color:#75b9ff; font-size:.75rem; text-transform:uppercase; letter-spacing:.12em; font-weight:700; }
    h1 { margin:0; font-size:clamp(1.2rem,3vw,1.8rem); line-height:1.3; overflow-wrap:anywhere; }
    .metadata { display:flex; flex-wrap:wrap; gap:.55rem 1rem; margin-top:.8rem; color:var(--muted); font-size:.85rem; }
    .metadata span { display:inline-flex; align-items:center; gap:.4rem; }
    .preview { min-height:180px; margin:clamp(1rem,3vw,1.5rem); padding:clamp(.65rem,2vw,1rem); display:grid; place-items:center; border:1px solid var(--border); border-radius:16px; background:#070b13; }
    .preview > video, .preview > .plyr { width:100%; max-height:72vh; border-radius:12px; }
    .preview audio { width:min(680px,100%); }
    .shared-image { display:block; max-width:100%; max-height:72vh; object-fit:contain; border-radius:10px; }
    .document-viewer { width:100%; max-height:72vh; overflow:auto; display:flex; flex-direction:column; align-items:center; gap:12px; padding:4px; }
    .document-viewer canvas { display:block; max-width:100%; height:auto; border-radius:6px; background:#fff; box-shadow:0 4px 16px rgba(0,0,0,.3); }
    .code-panel { width:100%; max-height:68vh; overflow:auto; border:1px solid var(--border); border-radius:10px; background:#050811; }
    .code-panel pre { margin:0; padding:1rem; color:#e6edf3; text-align:left; white-space:pre-wrap; overflow-wrap:anywhere; font: .85rem/1.6 ui-monospace,SFMono-Regular,Consolas,monospace; }
    .loading,.unsupported { color:var(--muted); text-align:center; padding:2rem 1rem; }
    .unsupported i { font-size:2rem; display:block; margin-bottom:.75rem; }
    .actions { display:flex; flex-wrap:wrap; gap:.7rem; padding:0 clamp(1rem,3vw,1.5rem) clamp(1.2rem,4vw,2rem); }
    .button { min-height:44px; flex:1 1 180px; display:inline-flex; align-items:center; justify-content:center; gap:.55rem; border:1px solid var(--border); border-radius:11px; padding:.75rem 1rem; color:var(--text); text-decoration:none; font:600 .9rem system-ui; cursor:pointer; background:rgba(255,255,255,.06); }
    .button:hover { border-color:rgba(10,132,255,.7); background:rgba(10,132,255,.12); }
    .button.primary { border:0; background:linear-gradient(135deg,#0a84ff,#5e5ce6); }
    .status { min-height:1.25rem; padding:0 .5rem 1rem; text-align:center; color:var(--muted); font-size:.82rem; }
    @media(max-width:520px) { body { padding:.8rem; } .preview { margin:.8rem; } .actions { gap:.5rem; } .button { flex-basis:100%; } }
  </style>
</head>
<body>
  <main class="viewer">
    <div class="brand"><span class="brand-mark"><i class="fas fa-cloud"></i></span> TeleDrive Public Viewer</div>
    <section class="card">
      <header class="heading">
        <p class="eyebrow">Shared file</p>
        <h1>${escapeHtml(name)}</h1>
        <div class="metadata">
          <span><i class="fas fa-database"></i> ${size ? escapeHtml((size / (1024 * 1024)).toFixed(2) + ' MB') : 'Size unavailable'}</span>
          <span><i class="fas fa-file-lines"></i> ${escapeHtml(type)}</span>
        </div>
      </header>
      <div class="preview" id="preview">${preview}</div>
      <div class="actions">
        <button class="button" type="button" id="copyLink"><i class="fas fa-link"></i> Copy Link</button>
        ${isText ? '<button class="button" type="button" id="copyCode" hidden><i class="fas fa-copy"></i> Copy Code</button>' : ''}
        <a class="button primary" href="${escapeHtml(rawUrl)}?download=1"><i class="fas fa-download"></i> Download File</a>
      </div>
      <div class="status" id="status" aria-live="polite"></div>
    </section>
  </main>
  <script>
    const share = ${config};
    const previewEl = document.getElementById('preview');
    const statusEl = document.getElementById('status');
    const maxTextBytes = 1024 * 1024;
    document.getElementById('copyLink').addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(window.location.href);
        statusEl.textContent = 'Share link copied.';
      } catch (error) {
        statusEl.textContent = 'Could not copy link: ' + error.message;
      }
    });

    if (document.getElementById('sharedVideo') && window.Plyr) {
      new Plyr('#sharedVideo', {
        controls: ['play-large', 'rewind', 'play', 'fast-forward', 'progress', 'current-time', 'duration', 'mute', 'volume', 'settings', 'pip', 'fullscreen'],
        settings: ['speed'],
        speed: { selected: 1, options: [0.5, 0.75, 1, 1.25, 1.5, 2] },
        seekTime: 10
      });
    }
    if (document.getElementById('sharedAudio') && window.Plyr) {
      new Plyr('#sharedAudio', {
        controls: ['play', 'progress', 'current-time', 'duration', 'mute', 'volume', 'settings'],
        settings: ['speed'],
        speed: { selected: 1, options: [0.5, 0.75, 1, 1.25, 1.5, 2] }
      });
    }

    async function renderPdf() {
      const viewer = document.getElementById('pdfViewer');
      try {
        const response = await fetch(share.rawUrl);
        if (!response.ok) throw new Error('PDF download failed');
        const buffer = await response.arrayBuffer();
        if (!window.pdfjsLib) throw new Error('PDF.js is unavailable');
        window.pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
        const pdf = await window.pdfjsLib.getDocument({ data: buffer }).promise;
        viewer.replaceChildren();
        for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
          const page = await pdf.getPage(pageNumber);
          const viewport = page.getViewport({ scale: 1.25 });
          const canvas = document.createElement('canvas');
          const context = canvas.getContext('2d');
          if (!context) throw new Error('Canvas is unavailable');
          canvas.width = viewport.width;
          canvas.height = viewport.height;
          viewer.appendChild(canvas);
          await page.render({ canvasContext: context, viewport }).promise;
        }
      } catch (error) {
        viewer.textContent = 'Could not render PDF preview. Use Download File instead.';
      }
    }

    async function renderText() {
      const viewer = document.getElementById('textViewer');
      const copyButton = document.getElementById('copyCode');
      try {
        if (share.size > maxTextBytes) throw new Error('This file is larger than 1 MB.');
        const response = await fetch(share.rawUrl);
        if (!response.ok) throw new Error('File download failed');
        const contentLength = Number(response.headers.get('Content-Length'));
        if (contentLength > maxTextBytes) throw new Error('This file is larger than 1 MB.');
        const text = await response.text();
        if (new TextEncoder().encode(text).length > maxTextBytes) throw new Error('This file is larger than 1 MB.');
        viewer.replaceChildren();
        const panel = document.createElement('div');
        panel.className = 'code-panel';
        const pre = document.createElement('pre');
        pre.textContent = text;
        panel.appendChild(pre);
        viewer.appendChild(panel);
        copyButton.hidden = false;
        copyButton.addEventListener('click', async () => {
          try {
            await navigator.clipboard.writeText(text);
            statusEl.textContent = 'Code copied.';
          } catch (error) {
            statusEl.textContent = 'Could not copy code: ' + error.message;
          }
        });
      } catch (error) {
        viewer.textContent = error.message || 'Could not load text preview.';
      }
    }

    if (share.isPdf) renderPdf();
    if (share.isText) renderText();
  </script>
</body>
</html>`);
});

app.get('/s/:token/raw', async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    const download = req.query.download === '1';
    try {
        const item = decryptToken(req.params.token);
        if (!item || item.type === 'folder' || item.msgId === undefined || !Number.isSafeInteger(Number(item.msgId)) || Number(item.msgId) <= 0) {
            return res.status(404).send('Link invalid');
        }

        const telegramClient = await getClientForPhone(item.phone);
        if (!telegramClient) return res.status(503).send('Owner session offline.');

        const [message] = await telegramClient.getMessages('me', { ids: [item.msgId] });
        const info = message && getMediaInfo(message);
        if (!message || !info) return res.status(404).send('File not found on Telegram.');

        await streamTelegramMedia(req, res, telegramClient, message, info, download);
    } catch (error) {
        if (!res.headersSent) res.status(500).send(error.message);
    }
});

app.get('/', (req, res) => {
    const userId = getUserId(req, res);
    if (!activeUsers[userId] || !activeUsers[userId].isLoggedIn) {
        return res.redirect('/login.html');
    }
    res.sendFile(path.join(__dirname, 'index.html'));
});

app.get('/login.html', (req, res) => res.sendFile(path.join(__dirname, 'login.html')));
app.get('/verify.html', (req, res) => res.sendFile(path.join(__dirname, 'verify.html')));

app.listen(PORT, '0.0.0.0', () => {
    console.log(`সার্ভার চালু আছে: http://0.0.0.0:${PORT}`);
});