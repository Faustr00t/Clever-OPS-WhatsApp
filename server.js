require('dotenv').config();
const express = require('express');
const http = require('http');
const fs = require('fs');
const { Server } = require('socket.io');
const { Client, LocalAuth, MessageMedia } = require('whatsapp-web.js');
const qrcode = require('qrcode');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');
const { summaryService } = require('./services/summary');
const { GroupMonitorService } = require('./services/dashboard/GroupMonitorService');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 12 * 1024 * 1024 });

const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || '127.0.0.1';
const APP_TOKEN = process.env.APP_TOKEN;
if (!['localhost', '127.0.0.1', '::1'].includes(HOST) && !APP_TOKEN) {
    throw new Error('APP_TOKEN es obligatorio cuando HOST expone la app fuera de localhost');
}
const summaryRequests = new Map();
function allowSummary(ip) {
    const key = ip.toLowerCase().replace(/^::ffff:/, '');
    const now = Date.now();
    for (const [client, limit] of summaryRequests) if (now - limit.start >= 60000) summaryRequests.delete(client);
    const limit = summaryRequests.get(key);
    if (!limit || now - limit.start >= 60000) {
        summaryRequests.set(key, { start: now, count: 1 });
        return true;
    }
    if (limit.count >= 5) return false;
    limit.count++;
    return true;
}
const isAuthorized = (token) => !APP_TOKEN || token === APP_TOKEN;
io.use((socket, next) => isAuthorized(socket.handshake.auth?.token) ? next() : next(new Error('unauthorized')));
// shortcut: archivos de hasta 8 MB; para archivos mayores, migrar a carga HTTP por streaming.
const MAX_MEDIA_SIZE = 8 * 1024 * 1024;
const authDataPath = process.env.WHATSAPP_AUTH_PATH || (process.env.VERCEL ? path.join(os.tmpdir(), '.wwebjs_auth') : path.join(__dirname, '.wwebjs_auth'));
const authSessionPath = path.join(authDataPath, 'session');
const instanceLockPath = path.join(authDataPath, 'instance.lock');
let ownsInstanceLock = false;

class SessionSafeLocalAuth extends LocalAuth {
    // Se elimina el perfil desde la app después de cerrar Chromium.
    async logout() {}
}

function getWhatsAppUserAgent() {
    try {
        const chromiumPath = process.env.PUPPETEER_EXECUTABLE_PATH || 'chromium';
        const version = execFileSync(chromiumPath, ['--version'], { encoding: 'utf8' }).match(/\d+\.\d+\.\d+\.\d+/)?.[0];
        if (version) return `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${version} Safari/537.36`;
    } catch (err) {
        console.warn('No se pudo detectar la versión de Chromium; se usará el agente predeterminado de whatsapp-web.js:', err.message);
    }
}

function acquireInstanceLock() {
    fs.mkdirSync(path.dirname(instanceLockPath), { recursive: true });
    try {
        fs.writeFileSync(instanceLockPath, String(process.pid), { flag: 'wx' });
        ownsInstanceLock = true;
        return true;
    } catch (err) {
        if (err.code !== 'EEXIST') throw err;
        let pid;
        try {
            pid = Number(fs.readFileSync(instanceLockPath, 'utf8'));
        } catch (readError) {
            if (readError.code === 'ENOENT') return acquireInstanceLock();
            throw readError;
        }
        if (!Number.isSafeInteger(pid) || pid < 1) return false;
        try {
            process.kill(pid, 0);
            return false;
        } catch (processError) {
            if (processError.code !== 'ESRCH') throw processError;
            const recoveryPath = `${instanceLockPath}.recovery`;
            try {
                fs.mkdirSync(recoveryPath);
            } catch (recoveryError) {
                if (recoveryError.code === 'EEXIST') return false;
                throw recoveryError;
            }
            try {
                if (Number(fs.readFileSync(instanceLockPath, 'utf8')) !== pid) return false;
                try {
                    process.kill(pid, 0);
                    return false;
                } catch (ownerError) {
                    if (ownerError.code !== 'ESRCH') throw ownerError;
                    fs.unlinkSync(instanceLockPath);
                }
            } finally {
                fs.rmdirSync(recoveryPath);
            }
            return acquireInstanceLock();
        }
    }
}

function releaseInstanceLock() {
    if (!ownsInstanceLock) return;
    try {
        if (fs.readFileSync(instanceLockPath, 'utf8') === String(process.pid)) fs.unlinkSync(instanceLockPath);
    } catch (err) {
        if (err.code !== 'ENOENT') console.error('No se pudo liberar el bloqueo de WhatsApp:', err);
    }
    ownsInstanceLock = false;
}

// Servir archivos estáticos del frontend
app.use(express.static(path.join(__dirname, 'public')));
app.use((req, res, next) => {
    if (isAuthorized(req.get('authorization')?.replace(/^Bearer\s+/i, ''))) return next();
    res.status(401).json({ ok: false, error: 'No autorizado' });
});
app.use(express.json());

// Estado de la conexión
// 'disconnected' | 'connecting' | 'connected'
let connectionState = {
    status: 'disconnected',
    qrCode: null,
    info: null
};

const MAX_RECONNECT_ATTEMPTS = 3;
const RECONNECT_DELAYS_MS = [5000, 15000, 30000];
const CLIENT_DESTROY_TIMEOUT_MS = 8000;
const CHAT_REFRESH_DEBOUNCE_MS = 400;
const CHAT_STALE_MS = 5000;
const CHAT_TIMEOUT_BACKOFF_MS = 15000;
const RECOVERABLE_DISCONNECT_REASONS = new Set([
    'BROWSER_DISCONNECTED',
    'PAGE_CLOSED',
    'PAGE_CRASHED',
    'BROWSER_FRAME_DETACHED',
    'PROTOCOL_UNRESPONSIVE',
    'CONFLICT'
]);

let client = null;
let closingClient = false;
let manualDisconnect = false;
let shuttingDown = false;
process.once('exit', () => {
    shuttingDown = true;
    releaseInstanceLock();
});
let chatRefreshTimer = null;
let reconnectTimer = null;
let reconnectAttempts = 0;
let chatsCache = [];
let lastChatsFetchAt = 0;
let chatsRefreshInFlight = null;
let chatsRefreshQueued = false;
let chatsBackoffUntil = 0;
let dashboardBatchRunning = false;
const monitoredClients = new WeakSet();
const sessionAuthenticatedClients = new WeakSet();
const groupMonitor = new GroupMonitorService(summaryService);

function emitDashboardGroups(target = io) {
    target.emit('dashboard_groups', {
        groups: groupMonitor.getAll(),
        provider: summaryService.getProviderName()
    });
}

function isWhatsAppClientReady(whatsappClient = client) {
    return Boolean(whatsappClient && client === whatsappClient && !closingClient && connectionState.status === 'connected');
}

function clearReconnectTimer() {
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }
}

function clearChatTimers() {
    if (chatRefreshTimer) {
        clearTimeout(chatRefreshTimer);
        chatRefreshTimer = null;
    }
    chatsRefreshQueued = false;
}

function resetSessionCaches() {
    chatsCache = [];
    lastChatsFetchAt = 0;
    chatsBackoffUntil = 0;
}

function isFatalPuppeteerError(err) {
    const msg = err?.message || '';
    return (
        msg.includes('detached Frame') ||
        msg.includes('Target closed') ||
        msg.includes('Session closed') ||
        msg.includes('Execution context was destroyed') ||
        msg.includes('Browser has been closed') ||
        msg.includes('Protocol error')
    );
}

function isProtocolTimeoutError(err) {
    const msg = err?.message || '';
    return err?.name === 'ProtocolError' || msg.includes('Runtime.callFunctionOn timed out') || msg.includes('timed out');
}

function withTimeout(promise, ms, label) {
    let timer;
    return Promise.race([
        promise,
        new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(`${label} superó ${ms} ms`)), ms);
        })
    ]).finally(() => clearTimeout(timer));
}

function forceKillBrowserProcess(whatsappClient) {
    try {
        const proc = whatsappClient?.pupBrowser?.process?.();
        if (proc && !proc.killed && proc.exitCode === null) {
            proc.kill('SIGKILL');
        }
    } catch (err) {
        console.warn('No se pudo finalizar el proceso de Chromium:', err.message);
    }
}

async function destroyClientSafely(whatsappClient) {
    if (!whatsappClient) return;
    closingClient = true;
    clearReconnectTimer();
    clearChatTimers();

    try {
        try {
            await withTimeout(whatsappClient.destroy(), CLIENT_DESTROY_TIMEOUT_MS, 'destroy');
        } catch (err) {
            console.warn('Error al destruir cliente:', err.message);
            forceKillBrowserProcess(whatsappClient);
        }

        if (whatsappClient.pupBrowser?.isConnected?.()) {
            forceKillBrowserProcess(whatsappClient);
        }
    } finally {
        if (client === whatsappClient) client = null;
        closingClient = false;
        releaseInstanceLock();
    }
}

function scheduleReconnect(reason) {
    if (manualDisconnect || shuttingDown || reconnectTimer || client || closingClient) return false;
    if (reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) return false;

    const delayMs = RECONNECT_DELAYS_MS[Math.min(reconnectAttempts, RECONNECT_DELAYS_MS.length - 1)];
    reconnectAttempts += 1;
    const attempt = reconnectAttempts;

    connectionState.status = 'disconnected';
    connectionState.qrCode = null;
    connectionState.info = null;
    delete connectionState.error;
    connectionState.message = `Conexión interrumpida (${reason}). Reintentando en ${Math.round(delayMs / 1000)} s (${attempt}/${MAX_RECONNECT_ATTEMPTS})...`;
    io.emit('status_change', connectionState);

    console.warn(`[RECONNECT SCHEDULED] motivo=${reason}; intento=${attempt}/${MAX_RECONNECT_ATTEMPTS}; espera=${delayMs}ms`);
    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (manualDisconnect || shuttingDown || client || closingClient) return;
        initWhatsAppClient({ isReconnect: true });
    }, delayMs);

    return true;
}

async function handleClientDisconnect(whatsappClient, reason, { hadSession = false, errorMessage = null, loggedOut = false } = {}) {
    if (client !== whatsappClient || closingClient) return;

    const wasAuthenticated = hadSession || sessionAuthenticatedClients.has(whatsappClient);
    const isLogout = loggedOut || reason === 'LOGOUT';

    if (isLogout) {
        resetSessionCaches();
        groupMonitor.clear();
        emitDashboardGroups(io);
    }

    await destroyClientSafely(whatsappClient);

    connectionState.status = 'disconnected';
    connectionState.qrCode = null;
    connectionState.info = null;
    delete connectionState.message;
    delete connectionState.error;
    delete connectionState.loggedOut;

    if (isLogout) {
        connectionState.loggedOut = true;
        connectionState.message = 'Sesión cerrada desde WhatsApp.';
        io.emit('status_change', connectionState);
        return;
    }

    const canRecover = !manualDisconnect && !shuttingDown &&
        RECOVERABLE_DISCONNECT_REASONS.has(reason) &&
        (wasAuthenticated || fs.existsSync(authSessionPath));

    if (canRecover && scheduleReconnect(reason)) return;

    if (canRecover && reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
        connectionState.error = 'No se pudo restablecer la sesión automáticamente. Haz clic en Conectar para reintentar.';
    } else if (errorMessage) {
        connectionState.error = errorMessage;
    } else if (reason === 'Max qrcode retries reached') {
        connectionState.message = 'El código QR expiró. Haz clic en Conectar para generar uno nuevo.';
    }

    io.emit('status_change', connectionState);
}

function attachPuppeteerLifecycleHandlers(whatsappClient, initStageRef) {
    if (monitoredClients.has(whatsappClient)) return;
    if (!whatsappClient.pupBrowser && !whatsappClient.pupPage) return;

    monitoredClients.add(whatsappClient);

    if (whatsappClient.pupBrowser) {
        whatsappClient.pupBrowser.once('disconnected', () => {
            if (client !== whatsappClient || closingClient) return;
            console.error(`[CHROMIUM DISCONNECTED] etapa=${initStageRef()}`);
            handleClientDisconnect(whatsappClient, 'BROWSER_DISCONNECTED', {
                errorMessage: 'El navegador de WhatsApp se cerró inesperadamente.'
            });
        });
    }

    if (whatsappClient.pupPage) {
        whatsappClient.pupPage.once('close', () => {
            if (client !== whatsappClient || closingClient) return;
            console.error(`[PAGE CLOSED] etapa=${initStageRef()}`);
            handleClientDisconnect(whatsappClient, 'PAGE_CLOSED', {
                errorMessage: 'La pestaña de WhatsApp Web se cerró inesperadamente.'
            });
        });

        whatsappClient.pupPage.on('error', (err) => {
            if (client !== whatsappClient || closingClient) return;
            console.error(`[PAGE CRASHED] etapa=${initStageRef()}:`, err);
            handleClientDisconnect(whatsappClient, 'PAGE_CRASHED', {
                errorMessage: 'La pestaña de WhatsApp Web falló.'
            });
        });
    }
}

/**
 * Resuelve de forma inteligente el nombre legible de un chat o contacto,
 * evitando identificadores internos como @lid o IDs numéricos anónimos.
 */
async function resolveChatDisplayName(chat) {
    let name = chat.name || chat.formattedTitle || '';

    // Si el nombre contiene @lid, es puramente numérico o está vacío
    const isLid = !name || name.includes('@lid') || (chat.id && chat.id._serialized && chat.id._serialized.includes('@lid'));

    if (isLid || !name || name === chat.id?.user) {
        try {
            // Intentar obtener el objeto Contacto de WhatsApp para extraer pushname o número
            const contact = await chat.getContact().catch(() => null);
            if (contact) {
                name = contact.name || contact.pushname || contact.formattedNumber || contact.number || '';
            }
        } catch (_) {
            // Fallback silencioso si no se puede resolver el contacto
        }
    }

    // Si aún contiene @lid o es una cadena numérica larga de LID
    if (!name || name.includes('@lid') || (/^\d{12,}$/.test(name) && chat.id?._serialized?.includes('@lid'))) {
        if (chat.isGroup) {
            name = (chat.name && !chat.name.includes('@lid')) ? chat.name : 'Grupo de WhatsApp';
        } else if (chat.id?.server === 'c.us' && chat.id?.user) {
            // Número telefónico tradicional pero sin nombre en agenda
            name = `+${chat.id.user}`;
        } else {
            name = 'Usuario de WhatsApp';
        }
    }

    return name;
}

/**
 * Normaliza y formatea un objeto de mensaje para el frontend
 */
function formatMessage(msg) {
    let authorName = msg.author || null;

    // Si el autor es un identificador @lid, intentar usar el nombre público (notifyName)
    if (authorName && authorName.includes('@lid')) {
        authorName = msg._data?.notifyName || null;
    } else if (authorName && authorName.includes('@c.us')) {
        const userNumber = authorName.split('@')[0];
        authorName = msg._data?.notifyName || `+${userNumber}`;
    }

    return {
        id: msg.id ? (msg.id._serialized || msg.id.id) : String(Date.now()),
        chatId: msg.fromMe ? msg.to : msg.from,
        from: msg.from,
        to: msg.to,
        fromMe: msg.fromMe,
        body: msg.body || (msg.hasMedia ? '[Archivo multimedia]' : ''),
        hasMedia: msg.hasMedia,
        mediaFilename: msg._data?.filename || null,
        type: msg.type,
        timestamp: msg.timestamp ? msg.timestamp * 1000 : Date.now(),
        author: authorName
    };
}

/**
 * Normaliza y formatea la lista de chats para el frontend
 */
function formatChats(rawChats) {
    const formatted = rawChats.map((chat) => {
        let lastMessageText = '';
        let lastMessageTime = null;

        if (chat.lastMessage) {
            lastMessageText = chat.lastMessage.body || (chat.lastMessage.hasMedia ? '[Multimedia]' : '');
            if (chat.lastMessage.timestamp) {
                lastMessageTime = chat.lastMessage.timestamp * 1000;
            }
        }

        const name = chat.name || chat.formattedTitle || '';
        const unresolved = !name || name.includes('@lid') || name === chat.id?.user || (/^\d{12,}$/.test(name) && chat.id?._serialized?.includes('@lid'));
        const resolvedName = unresolved
            ? chat.isGroup
                ? (name && !name.includes('@lid') ? name : 'Grupo de WhatsApp')
                : chat.id?.server === 'c.us' && chat.id?.user ? `+${chat.id.user}` : 'Usuario de WhatsApp'
            : name;

        return {
            id: chat.id._serialized,
            name: resolvedName,
            isGroup: chat.isGroup,
            unreadCount: chat.unreadCount || 0,
            timestamp: lastMessageTime || (chat.timestamp ? chat.timestamp * 1000 : Date.now()),
            lastMessage: lastMessageText
        };
    });

    return formatted.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
}

async function refreshChats(whatsappClient, { force = false, broadcast = true, targetSocket = null } = {}) {
    if (!whatsappClient || client !== whatsappClient || closingClient || connectionState.status !== 'connected') {
        return null;
    }

    if (chatsRefreshInFlight) {
        if (force) chatsRefreshQueued = true;
        const inFlightResult = await chatsRefreshInFlight;
        if (targetSocket && Array.isArray(inFlightResult)) {
            targetSocket.emit('chats_list', inFlightResult);
            emitDashboardGroups(targetSocket);
        }
        return inFlightResult;
    }

    if (!force && Date.now() < chatsBackoffUntil) return null;

    const runRefresh = async () => {
        let chatLoadStage = 'getChats';
        try {
            const rawChats = await whatsappClient.getChats();
            if (client !== whatsappClient || closingClient || connectionState.status !== 'connected') return null;
            chatLoadStage = 'formatChats';
            const formatted = formatChats(rawChats);
            if (client !== whatsappClient || closingClient || connectionState.status !== 'connected') return null;

            chatsCache = formatted;
            lastChatsFetchAt = Date.now();
            chatsBackoffUntil = 0;
            groupMonitor.syncGroups(formatted);

            if (broadcast) {
                io.emit('chats_list', formatted);
                emitDashboardGroups(io);
            } else if (targetSocket) {
                targetSocket.emit('chats_list', formatted);
                emitDashboardGroups(targetSocket);
            }
            return formatted;
        } catch (err) {
            console.error(`[CHATS LOAD ERROR] fase=${chatLoadStage}:`, err);
            if (client === whatsappClient && !closingClient) {
                if (isFatalPuppeteerError(err) || !whatsappClient.pupBrowser?.isConnected?.()) {
                    await handleClientDisconnect(whatsappClient, 'BROWSER_FRAME_DETACHED', {
                        hadSession: true,
                        errorMessage: 'Se perdió la conexión con el navegador de WhatsApp.'
                    });
                } else if (isProtocolTimeoutError(err)) {
                    chatsBackoffUntil = Date.now() + CHAT_TIMEOUT_BACKOFF_MS;
                    try {
                        await withTimeout(whatsappClient.getState(), 5000, 'health_check');
                    } catch (healthErr) {
                        console.error('El navegador de WhatsApp no respondió tras timeout en getChats():', healthErr.message);
                        if (client === whatsappClient && !closingClient) {
                            await handleClientDisconnect(whatsappClient, 'PROTOCOL_UNRESPONSIVE', {
                                hadSession: true,
                                errorMessage: 'WhatsApp Web dejó de responder y se está recuperando la sesión.'
                            });
                        }
                    }
                }
            }
            return null;
        } finally {
            chatsRefreshInFlight = null;
            if (chatsRefreshQueued && client === whatsappClient && !closingClient && connectionState.status === 'connected') {
                chatsRefreshQueued = false;
                scheduleChatListRefresh(whatsappClient);
            }
        }
    };

    chatsRefreshInFlight = runRefresh();
    return chatsRefreshInFlight;
}

function scheduleChatListRefresh(whatsappClient) {
    if (!whatsappClient || client !== whatsappClient || closingClient || connectionState.status !== 'connected') {
        return;
    }
    if (chatsRefreshInFlight) {
        chatsRefreshQueued = true;
        return;
    }
    clearTimeout(chatRefreshTimer);
    chatRefreshTimer = setTimeout(() => {
        chatRefreshTimer = null;
        refreshChats(whatsappClient, { broadcast: true });
    }, CHAT_REFRESH_DEBOUNCE_MS);
}

/**
 * Inicializa el cliente de WhatsApp
 */
function initWhatsAppClient({ isReconnect = false } = {}) {
    if (client || closingClient || shuttingDown) {
        console.log('Cliente ya inicializado, en proceso o cerrándose.');
        return;
    }

    clearReconnectTimer();
    if (!isReconnect) {
        reconnectAttempts = 0;
        manualDisconnect = false;
    }

    try {
        if (!acquireInstanceLock()) {
            connectionState.status = 'disconnected';
            connectionState.message = 'WhatsApp ya está abierto en otra instancia. Ciérrala antes de volver a conectar.';
            io.emit('status_change', connectionState);
            return;
        }
    } catch (err) {
        console.error('No se pudo bloquear la sesión de WhatsApp:', err);
        connectionState.status = 'disconnected';
        connectionState.error = err.message;
        io.emit('status_change', connectionState);
        return;
    }

    const initStartedAt = Date.now();
    let initStage = 'starting';
    let lastInitLog = initStartedAt;
    let initDiagnostics;
    const setInitStage = (stage) => {
        initStage = stage;
        lastInitLog = Date.now();
        console.log(`[${stage.toUpperCase()}] +${((lastInitLog - initStartedAt) / 1000).toFixed(1)}s`);
    };
    const hadPersistedSession = fs.existsSync(path.join(authSessionPath, 'Default'));
    console.log(`[INIT] Iniciando cliente de WhatsApp${isReconnect ? ' (reconexión)' : ''}...`);
    connectionState.status = 'connecting';
    connectionState.qrCode = null;
    delete connectionState.error;
    delete connectionState.loggedOut;
    if (isReconnect) {
        connectionState.message = 'Reconectando sesión de WhatsApp...';
    } else {
        delete connectionState.message;
    }
    io.emit('status_change', connectionState);

    const whatsappClient = client = new Client({
        authStrategy: new SessionSafeLocalAuth({
            dataPath: authDataPath
        }),
        authTimeoutMs: 180000,
        qrMaxRetries: 10,
        webVersionCache: { type: 'none' },
        userAgent: getWhatsAppUserAgent(),
        puppeteer: {
            headless: true,
            timeout: 180000,
            defaultViewport: { width: 800, height: 600 },
            executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || undefined,
            args: [
                '--no-sandbox',
                '--disable-setuid-sandbox',
                '--disable-dev-shm-usage',
                '--no-first-run',
                '--no-zygote',
                '--disable-gpu',
                '--disable-extensions',
                '--disable-default-apps',
                '--mute-audio',
                '--disable-background-networking',
                '--disable-background-timer-throttling',
                '--disable-backgrounding-occluded-windows',
                '--disable-breakpad',
                '--disable-component-extensions-with-background-pages',
                '--disable-features=Translate,BackForwardCache,AcceptCHFrame,MediaRouter,OptimizationHints',
                '--disable-ipc-flooding-protection',
                '--disable-renderer-backgrounding',
                '--disable-site-isolation-trials',
                '--force-color-profile=srgb',
                '--metrics-recording-only',
                '--js-flags=--max-old-space-size=256'
            ]
        }
    });

    setInitStage('whatsapp client created');
    const getInitStage = () => initStage;
    initDiagnostics = setInterval(() => {
        if (client !== whatsappClient || connectionState.status !== 'connecting') {
            clearInterval(initDiagnostics);
            return;
        }
        attachPuppeteerLifecycleHandlers(whatsappClient, getInitStage);
        const now = Date.now();
        if (now - lastInitLog >= 30000) {
            console.warn(`[INIT WAIT] etapa=${initStage}; ${((now - initStartedAt) / 1000).toFixed(0)}s desde inicio; Chromium=${whatsappClient.pupBrowser?.process()?.pid || 'pendiente'}`);
            lastInitLog = now;
        }
    }, 10000);

    // Evento: Progreso de carga interna de WhatsApp Web
    whatsappClient.on('loading_screen', (percent, message) => {
        setInitStage(`loading ${percent}%`);
        console.log(`[WhatsApp Web] Cargando: ${percent}% - ${message || 'Iniciando'}`);
        if (percent >= 100 && !connectionState.qrCode) {
            connectionState.message = 'WhatsApp Web cargado; esperando el código QR...';
            io.emit('status_change', connectionState);
        }
        io.emit('loading_progress', { percent, message });
    });

    // Evento: Generación de código QR
    whatsappClient.on('qr', async (qr) => {
        setInitStage('qr generated');
        console.log('[QR GENERATED] Creando imagen para el frontend...');
        try {
            const qrDataUrl = await qrcode.toDataURL(qr, { width: 280, margin: 2 });
            if (client !== whatsappClient || closingClient) return;
            connectionState.status = 'connecting';
            connectionState.qrCode = qrDataUrl;
            delete connectionState.message;
            delete connectionState.error;
            console.log(`[QR SENT] Imagen enviada a clientes conectados (+${((Date.now() - initStartedAt) / 1000).toFixed(1)}s)`);
            io.emit('status_change', connectionState);
        } catch (err) {
            console.error('Error generando imagen QR:', err);
            connectionState.status = 'connecting';
            connectionState.qrCode = null;
            connectionState.message = 'No se pudo generar el código QR. Intenta conectar de nuevo.';
            io.emit('status_change', connectionState);
        }
    });

    // Evento: Autenticado
    whatsappClient.on('authenticated', () => {
        setInitStage('authenticated');
        console.log(`[AUTHENTICATED] (+${((Date.now() - initStartedAt) / 1000).toFixed(1)}s)`);
        connectionState.status = 'connecting';
        connectionState.qrCode = null;
        io.emit('status_change', { ...connectionState, message: 'Autenticado. Cargando datos...' });
    });

    // Evento: Listo / Conectado
    whatsappClient.on('ready', async () => {
        clearInterval(initDiagnostics);
        attachPuppeteerLifecycleHandlers(whatsappClient, getInitStage);
        sessionAuthenticatedClients.add(whatsappClient);
        reconnectAttempts = 0;
        setInitStage('ready');
        console.log(`[READY] WhatsApp conectado (+${((Date.now() - initStartedAt) / 1000).toFixed(1)}s)`);
        connectionState.status = 'connected';
        connectionState.qrCode = null;
        delete connectionState.message;
        delete connectionState.error;
        delete connectionState.loggedOut;
        connectionState.info = whatsappClient.info ? {
            wid: whatsappClient.info.wid ? whatsappClient.info.wid._serialized : null,
            pushname: whatsappClient.info.pushname || 'Usuario'
        } : null;

        io.emit('status_change', connectionState);

        // Notificar y recuperar conversaciones iniciales o tras reconexión
        const formatted = await refreshChats(whatsappClient, { force: true, broadcast: true });
        if (!formatted) {
            io.emit('error_message', 'No se pudieron recuperar las conversaciones.');
        }
    });

    // Evento: Fallo de autenticación
    whatsappClient.on('auth_failure', async (msg) => {
        if (client !== whatsappClient || closingClient) return;
        clearInterval(initDiagnostics);
        console.error(`[AUTH FAILURE] etapa=${initStage}:`, msg);
        try {
            await fs.promises.rm(authSessionPath, { recursive: true, force: true, maxRetries: 10 });
        } catch (err) {
            console.error('Error limpiando la sesión local tras fallo de autenticación:', err);
        }
        await handleClientDisconnect(whatsappClient, 'AUTH_FAILURE', { errorMessage: 'Fallo al autenticar' });
    });

    // Evento: Desconectado
    whatsappClient.on('disconnected', async (reason) => {
        if (client !== whatsappClient || closingClient) return;
        clearInterval(initDiagnostics);
        console.log(`[DISCONNECTED] etapa=${initStage}:`, reason);
        if (reason === 'LOGOUT') {
            try {
                await fs.promises.rm(authSessionPath, { recursive: true, force: true, maxRetries: 10 });
            } catch (err) {
                console.error('Error limpiando la sesión local:', err);
            }
        }
        await handleClientDisconnect(whatsappClient, reason, { hadSession: true });
    });

    whatsappClient.on('error', (err) => console.error(`[WHATSAPP ERROR] etapa=${initStage}:`, err));

    // Evento: Nuevo mensaje (recibido o enviado por el usuario)
    whatsappClient.on('message_create', async (msg) => {
        try {
            const formattedMsg = formatMessage(msg);
            io.emit('new_message', formattedMsg);

            const updatedGroup = groupMonitor.onNewMessage(formattedMsg);
            if (updatedGroup) {
                io.emit('group_summary_update', updatedGroup);
            }

            scheduleChatListRefresh(whatsappClient);
        } catch (err) {
            console.error('Error procesando nuevo mensaje:', err);
        }
    });

    whatsappClient.initialize().then(() => {
        if (whatsappClient.pupBrowser) {
            console.log(`[CHROMIUM STARTED] PID ${whatsappClient.pupBrowser.process()?.pid || 'desconocido'} (+${((Date.now() - initStartedAt) / 1000).toFixed(1)}s)`);
        }
        attachPuppeteerLifecycleHandlers(whatsappClient, getInitStage);
    }).catch(async err => {
        if (client !== whatsappClient || closingClient) return;
        clearInterval(initDiagnostics);
        console.error(`[INIT ERROR] etapa=${initStage} (+${((Date.now() - initStartedAt) / 1000).toFixed(1)}s):`, err);
        await destroyClientSafely(whatsappClient);

        connectionState.status = 'disconnected';
        connectionState.qrCode = null;
        connectionState.info = null;
        delete connectionState.message;
        delete connectionState.loggedOut;

        if (!manualDisconnect && !shuttingDown && hadPersistedSession && scheduleReconnect('INIT_ERROR')) return;

        connectionState.error = err.message;
        io.emit('status_change', connectionState);
    });
}

// Configuración de WebSockets con Socket.io
io.on('connection', async (socket) => {
    console.log('Nuevo cliente web conectado a socket');

    // Enviar estado actual de inmediato y configuración de IA
    socket.emit('status_change', connectionState);
    socket.emit('dashboard_config', { provider: summaryService.getProviderName() });

    // Si ya está conectado, enviar caché al instante y refrescar si está desactualizada
    if (client && !closingClient && connectionState.status === 'connected') {
        if (chatsCache.length > 0) {
            socket.emit('chats_list', chatsCache);
            if (groupMonitor.getAll().length === 0) {
                groupMonitor.syncGroups(chatsCache);
            }
            emitDashboardGroups(socket);
        }
        if (chatsCache.length === 0 || Date.now() - lastChatsFetchAt > CHAT_STALE_MS) {
            refreshChats(client, { force: chatsCache.length === 0, broadcast: false, targetSocket: socket });
        }
    }

    // Solicitar iniciar conexión si está desconectado
    socket.on('start_connection', () => {
        if (connectionState.status === 'disconnected' && !client && !closingClient && !reconnectTimer) {
            initWhatsAppClient({ isReconnect: false });
        }
    });

    // Solicitar refrescar lista de conversaciones
    socket.on('get_chats', async () => {
        const whatsappClient = client;
        if (!whatsappClient || closingClient || connectionState.status !== 'connected') {
            return socket.emit('error_message', 'WhatsApp no está conectado en este momento.');
        }
        if (chatsCache.length > 0 && Date.now() - lastChatsFetchAt <= CHAT_STALE_MS) {
            return socket.emit('chats_list', chatsCache);
        }
        const formatted = await refreshChats(whatsappClient, { force: true, broadcast: false, targetSocket: socket });
        if (!formatted) {
            socket.emit('error_message', 'No se pudieron obtener las conversaciones');
        }
    });

    // Solicitar mensajes de una conversación
    socket.on('get_messages', async (chatId) => {
        const whatsappClient = client;
        if (!whatsappClient || closingClient || connectionState.status !== 'connected') {
            return socket.emit('messages_list', {
                chatId,
                messages: [],
                error: 'WhatsApp no está conectado en este momento.'
            });
        }
        try {
            const chat = await whatsappClient.getChatById(chatId);
            if (!chat) {
                return socket.emit('messages_list', {
                    chatId,
                    messages: [],
                    error: 'No se encontró la conversación.'
                });
            }
            const messages = await chat.fetchMessages({ limit: 51 });
            socket.emit('messages_list', {
                chatId,
                messages: messages.slice(-50).map(formatMessage),
                hasMore: messages.length > 50
            });
        } catch (err) {
            console.error(`Error obteniendo mensajes para ${chatId}:`, err);
            if (isFatalPuppeteerError(err) && client === whatsappClient && !closingClient) {
                handleClientDisconnect(whatsappClient, 'BROWSER_FRAME_DETACHED', {
                    hadSession: true,
                    errorMessage: 'Se perdió la conexión con el navegador de WhatsApp.'
                });
            }
            socket.emit('messages_list', {
                chatId,
                messages: [],
                error: 'No se pudieron cargar los mensajes en este momento.'
            });
        }
    });

    socket.on('load_older_messages', async ({ chatId, offset } = {}) => {
        const whatsappClient = client;
        if (!whatsappClient || closingClient || connectionState.status !== 'connected') {
            return socket.emit('older_messages', {
                chatId,
                messages: [],
                hasMore: true,
                error: 'WhatsApp no está conectado en este momento.'
            });
        }
        if (typeof chatId !== 'string' || !Number.isSafeInteger(offset) || offset < 50) {
            return socket.emit('older_messages', { chatId, messages: [], hasMore: true, error: 'Solicitud de historial no válida' });
        }
        try {
            const chat = await client.getChatById(chatId);
            const messages = await chat.fetchMessages({ limit: offset + 51 });
            const olderMessages = messages.slice(0, Math.max(0, messages.length - offset)).slice(-50);
            socket.emit('older_messages', {
                chatId,
                messages: olderMessages.map(formatMessage),
                hasMore: messages.length > offset + 50
            });
        } catch (err) {
            console.error(`Error obteniendo mensajes anteriores para ${chatId}:`, err);
            if (isFatalPuppeteerError(err) && client === whatsappClient && !closingClient) {
                handleClientDisconnect(whatsappClient, 'BROWSER_FRAME_DETACHED', {
                    hadSession: true,
                    errorMessage: 'Se perdió la conexión con el navegador de WhatsApp.'
                });
            }
            socket.emit('older_messages', { chatId, messages: [], hasMore: true, error: 'No se pudieron cargar los mensajes anteriores' });
        }
    });

    socket.on('send_message', async (data, acknowledge) => {
        const whatsappClient = client;
        try {
            if (!whatsappClient || closingClient || connectionState.status !== 'connected') {
                throw new Error('WhatsApp no está conectado');
            }
            const { chatId, body = '', media } = data || {};
            if (typeof chatId !== 'string' || typeof body !== 'string' || (!body.trim() && !media)) {
                throw new Error('Escribe un mensaje o selecciona un archivo');
            }

            const chat = await whatsappClient.getChatById(chatId);
            if (client !== whatsappClient || closingClient) {
                throw new Error('WhatsApp se desconectó antes de completar el envío. Revisa la conversación antes de volver a intentarlo.');
            }
            if (media) {
                if (typeof media.data !== 'string' || media.data.length % 4 !== 0 || !/^[\w+/]*={0,2}$/.test(media.data) || typeof media.mimetype !== 'string' || !/^[\w.+-]+\/[\w.+-]+$/.test(media.mimetype) || typeof media.filename !== 'string' || Buffer.byteLength(media.data, 'base64') > MAX_MEDIA_SIZE) {
                    throw new Error('El archivo no es válido o supera el límite de 8 MB');
                }
                await chat.sendMessage(new MessageMedia(media.mimetype, media.data, media.filename), body.trim() ? { caption: body.trim() } : {});
            } else {
                await chat.sendMessage(body.trim());
            }
            acknowledge?.({ ok: true });
        } catch (err) {
            console.error('Error enviando mensaje:', err);
            if (isFatalPuppeteerError(err) && client === whatsappClient && !closingClient) {
                handleClientDisconnect(whatsappClient, 'BROWSER_FRAME_DETACHED', {
                    hadSession: true,
                    errorMessage: 'Se perdió la conexión con el navegador de WhatsApp.'
                });
                acknowledge?.({ ok: false, error: 'WhatsApp Web perdió la conexión durante el envío. Reconéctalo y revisa la conversación antes de volver a intentarlo.' });
                return;
            }
            acknowledge?.({ ok: false, error: err.message || 'No se pudo enviar el mensaje' });
        }
    });

    socket.on('get_media', async (data, acknowledge) => {
        try {
            if (!client || connectionState.status !== 'connected') throw new Error('WhatsApp no está conectado');
            const { chatId, messageId } = data || {};
            if (typeof chatId !== 'string' || typeof messageId !== 'string') throw new Error('Mensaje no válido');
            const message = await client.getMessageById(messageId);
            if (!message?.hasMedia || (message.fromMe ? message.to : message.from) !== chatId) throw new Error('No se encontró el archivo');
            const media = await message.downloadMedia();
            if (!media) throw new Error('No se pudo descargar el archivo');
            if (Buffer.byteLength(media.data, 'base64') > MAX_MEDIA_SIZE) throw new Error('El archivo supera el límite de 8 MB');
            acknowledge?.({ ok: true, media });
        } catch (err) {
            console.error('Error obteniendo archivo multimedia:', err);
            acknowledge?.({ ok: false, error: err.message || 'No se pudo cargar el archivo' });
        }
    });

    // Generar resumen con la capa de abstracción SummaryService
    socket.on('generate_summary', async (data, acknowledge) => {
        if (!allowSummary(socket.handshake.address)) return acknowledge?.({ ok: false, error: 'Límite de resúmenes alcanzado. Intenta de nuevo en un minuto.' });
        const whatsappClient = client;
        try {
            let messages = data?.messages;

            // Si el cliente no pasó mensajes directamente pero proporcionó chatId, intentar leerlos del chat
            if ((!Array.isArray(messages) || messages.length === 0) && data?.chatId && client && connectionState.status === 'connected') {
                const chat = await client.getChatById(data.chatId);
                const rawMessages = await chat.fetchMessages({ limit: 50 });
                const chatDisplayName = await resolveChatDisplayName(chat);
                messages = rawMessages.map(m => {
                    let senderName = 'Contacto';
                    if (m.fromMe) {
                        senderName = 'Tú';
                    } else if (m._data?.notifyName) {
                        senderName = m._data.notifyName;
                    } else if (m.author && !m.author.includes('@lid')) {
                        senderName = m.author.split('@')[0];
                    } else {
                        senderName = chatDisplayName;
                    }
                    return {
                        sender: senderName,
                        content: m.body || (m.hasMedia ? '[Multimedia]' : '')
                    };
                }).filter(m => m.content.trim().length > 0);
            }

            if (!Array.isArray(messages) || messages.length === 0) {
                return acknowledge?.({
                    ok: false,
                    error: 'No se encontraron mensajes en esta conversación para generar el resumen.'
                });
            }

            const summary = await summaryService.generateSummary(messages);
            acknowledge?.({
                ok: true,
                summary,
                provider: summaryService.getProviderName()
            });
        } catch (err) {
            console.error('Error generando resumen:', err);
            if (isFatalPuppeteerError(err) && client === whatsappClient && !closingClient) {
                handleClientDisconnect(whatsappClient, 'BROWSER_FRAME_DETACHED', {
                    hadSession: true,
                    errorMessage: 'Se perdió la conexión con el navegador de WhatsApp.'
                });
            }
            acknowledge?.({
                ok: false,
                error: err.message || 'Error al generar el resumen de la conversación'
            });
        }
    });

    // Obtener listado actual de grupos para el Dashboard Operativo
    socket.on('get_dashboard_groups', async (acknowledge) => {
        const whatsappClient = client;
        if (!whatsappClient || closingClient || connectionState.status !== 'connected') {
            emitDashboardGroups(socket);
            return acknowledge?.({ ok: true, groups: [] });
        }
        try {
            if (groupMonitor.getAll().length === 0) {
                const formatted = chatsCache.length > 0
                    ? chatsCache
                    : await refreshChats(whatsappClient, { force: true, broadcast: false, targetSocket: socket });
                if (Array.isArray(formatted)) {
                    groupMonitor.syncGroups(formatted);
                }
            }
            const groups = groupMonitor.getAll();
            emitDashboardGroups(socket);
            acknowledge?.({ ok: true, groups, provider: summaryService.getProviderName() });
        } catch (err) {
            console.error('Error obteniendo grupos del dashboard:', err);
            acknowledge?.({ ok: false, error: err.message || 'No se pudieron obtener los grupos' });
        }
    });

    // Analizar o actualizar el resumen de un grupo específico en el Dashboard
    socket.on('analyze_group', async (data, acknowledge) => {
        const whatsappClient = client;
        try {
            if (!isWhatsAppClientReady(whatsappClient)) {
                throw new Error('WhatsApp no está conectado');
            }
            const { groupId, force = false, messageLimit = 50 } = data || {};
            if (typeof groupId !== 'string' || !groupId.trim()) {
                throw new Error('Identificador de grupo no válido');
            }

            const updatedGroup = await groupMonitor.analyzeGroup(whatsappClient, groupId, {
                force: Boolean(force),
                messageLimit,
                onUpdate: (group) => io.emit('group_summary_update', group),
                isClientActive: () => isWhatsAppClientReady(whatsappClient)
            });

            acknowledge?.({
                ok: true,
                group: updatedGroup,
                provider: summaryService.getProviderName()
            });
        } catch (err) {
            console.error('Error analizando grupo del dashboard:', err);
            acknowledge?.({
                ok: false,
                error: err.message || 'No se pudo analizar el grupo'
            });
        }
    });

    // Analizar en lote los grupos seleccionados o pendientes del Dashboard
    socket.on('analyze_dashboard_groups', async (data, acknowledge) => {
        const whatsappClient = client;
        if (!isWhatsAppClientReady(whatsappClient)) {
            return acknowledge?.({ ok: false, error: 'WhatsApp no está conectado' });
        }
        if (dashboardBatchRunning) {
            return acknowledge?.({ ok: false, error: 'Ya hay un análisis de grupos en progreso' });
        }

        const { groupIds, force = false, messageLimit = 50 } = data || {};
        const targetIds = Array.isArray(groupIds) && groupIds.length > 0
            ? groupIds.slice(0, 25)
            : groupMonitor.getAll().map(g => g.id).slice(0, 10);

        dashboardBatchRunning = true;
        try {
            const results = await groupMonitor.analyzeGroupsBatch(whatsappClient, targetIds, {
                force: Boolean(force),
                messageLimit,
                delayMs: summaryService.getProviderName() === 'GeminiProvider' ? 350 : 50,
                onUpdate: (group) => io.emit('group_summary_update', group),
                isClientActive: () => isWhatsAppClientReady(whatsappClient)
            });
            acknowledge?.({ ok: true, results, provider: summaryService.getProviderName() });
        } catch (err) {
            console.error('Error en análisis por lote de grupos:', err);
            acknowledge?.({ ok: false, error: err.message || 'Error al analizar los grupos' });
        } finally {
            dashboardBatchRunning = false;
        }
    });

    // Desconectar sesión manualmente
    socket.on('disconnect_session', async () => {
        const whatsappClient = client;
        manualDisconnect = true;
        clearReconnectTimer();

        if (whatsappClient) {
            closingClient = true;
            client = null;
            try {
                await withTimeout(whatsappClient.logout(), 5000, 'logout');
            } catch (e) {
                console.warn('Error al hacer logout:', e.message);
            }
            await destroyClientSafely(whatsappClient);
            try {
                await fs.promises.rm(authSessionPath, { recursive: true, force: true, maxRetries: 10 });
            } catch (e) {
                console.warn('Error al limpiar la sesión local:', e.message);
            }
        }

        resetSessionCaches();
        groupMonitor.clear();
        emitDashboardGroups(io);
        connectionState.status = 'disconnected';
        connectionState.qrCode = null;
        connectionState.info = null;
        delete connectionState.message;
        delete connectionState.error;
        connectionState.loggedOut = true;
        io.emit('status_change', connectionState);
    });
});

// Rutas API REST alternativas de apoyo
app.get('/api/status', (req, res) => {
    res.json({
        ...connectionState,
        provider: summaryService.getProviderName()
    });
});

app.get('/api/dashboard/groups', (req, res) => {
    res.json({
        ok: true,
        groups: groupMonitor.getAll(),
        provider: summaryService.getProviderName()
    });
});

// Endpoint REST alternativo para generación de resúmenes
app.post('/api/summary', async (req, res) => {
    if (!allowSummary(req.ip)) return res.status(429).json({ ok: false, error: 'Límite de resúmenes alcanzado. Intenta de nuevo en un minuto.' });
    try {
        const { messages } = req.body;
        if (!Array.isArray(messages)) {
            return res.status(400).json({ ok: false, error: 'El cuerpo debe incluir un arreglo de mensajes: [{ sender, content }]' });
        }
        const summary = await summaryService.generateSummary(messages);
        res.json({ ok: true, summary, provider: summaryService.getProviderName() });
    } catch (err) {
        res.status(500).json({ ok: false, error: err.message });
    }
});

server.listen(PORT, HOST, () => {
    console.log(`===============================================`);
    console.log(` Servidor de WhatsApp Web iniciado en puerto ${PORT}`);
    console.log(` Abre http://localhost:${PORT} en tu navegador`);
    console.log(`===============================================`);
});
