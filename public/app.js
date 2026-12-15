// Cliente Socket.io y lógica de interfaz
const socket = io({ auth: { token: sessionStorage.getItem('appToken') || '' } });
socket.on('connect_error', (error) => {
    if (error.message !== 'unauthorized') return;
    const token = prompt('Ingresa el token de acceso de la aplicación:');
    if (!token) return;
    sessionStorage.setItem('appToken', token);
    socket.auth.token = token;
    socket.connect();
});

// Estado en memoria de la UI
let currentStatus = 'disconnected';
let previousStatus = 'disconnected';
let activeView = 'dashboard';
let chats = [];
let activeChatId = null;
let currentChatMessages = [];
let messagesLoadingChatId = null;
let hasOlderMessages = false;
let olderMessagesLoading = false;
let summaryInFlight = false;
const chatMessagesCache = new Map();

// Resincronización al reconectar Socket.IO (no afecta la reconexión de WhatsApp)
let sawSocketDisconnect = false;
let reconnectResyncPendingAt = 0;
let lastReconnectResyncAt = 0;
const RECONNECT_RESYNC_THROTTLE_MS = 2000;
const RECONNECT_RESYNC_MAX_WAIT_MS = 60000;

// Estado del Dashboard Operativo y Grupos
let dashboardGroups = [];
let activeProviderName = 'MockSummaryProvider';
let dashboardFilter = 'all';
let autoAnalysisTriggeredForSession = false;
let dashboardBatchInFlight = false;

const PREFS_STORAGE_KEY = 'wa_monitor_prefs_v1';
const EXCLUDED_GROUPS_KEY = 'wa_monitor_excluded_groups_v1';

function loadPreferences() {
    try {
        const raw = JSON.parse(localStorage.getItem(PREFS_STORAGE_KEY) || '{}');
        return {
            autoAnalyze: raw.autoAnalyze !== false,
            messageLimit: [20, 30, 50].includes(Number(raw.messageLimit)) ? Number(raw.messageLimit) : 50,
            autoLimit: ['5', '10', '20', 'all'].includes(String(raw.autoLimit)) ? String(raw.autoLimit) : '10'
        };
    } catch {
        return { autoAnalyze: true, messageLimit: 50, autoLimit: '10' };
    }
}

function savePreferences(prefs) {
    try {
        localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(prefs));
    } catch (err) {
        console.warn('No se pudieron guardar las preferencias:', err);
    }
}

function loadExcludedGroups() {
    try {
        const parsed = JSON.parse(localStorage.getItem(EXCLUDED_GROUPS_KEY) || '[]');
        return new Set(Array.isArray(parsed) ? parsed : []);
    } catch {
        return new Set();
    }
}

function saveExcludedGroups(excludedSet) {
    try {
        localStorage.setItem(EXCLUDED_GROUPS_KEY, JSON.stringify([...excludedSet]));
    } catch (err) {
        console.warn('No se pudieron guardar los grupos excluidos:', err);
    }
}

let userPrefs = loadPreferences();
let excludedGroupIds = loadExcludedGroups();

// Elementos del DOM - Navegación y conexión
const navButtons = document.querySelectorAll('.nav-item[data-view]');
const workspaceViews = {
    dashboard: document.getElementById('view-dashboard'),
    whatsapp: document.getElementById('view-whatsapp'),
    groups: document.getElementById('view-groups'),
    settings: document.getElementById('view-settings')
};
const navBadgeStoppers = document.getElementById('nav-badge-stoppers');
const navBadgeUnread = document.getElementById('nav-badge-unread');
const navBadgeGroups = document.getElementById('nav-badge-groups');

const statusDot = document.getElementById('status-dot');
const statusText = document.getElementById('status-text');
const btnConnect = document.getElementById('btn-connect');
const btnDisconnect = document.getElementById('btn-disconnect');
const userDisplayName = document.getElementById('user-display-name');

// Elementos del DOM - Dashboard
const dashboardAuthBanner = document.getElementById('dashboard-auth-banner');
const btnDashboardConnect = document.getElementById('btn-dashboard-connect');
const dashboardKpis = document.getElementById('dashboard-kpis');
const dashboardToolbar = document.getElementById('dashboard-toolbar');
const dashboardGroupsGrid = document.getElementById('dashboard-groups-grid');
const dashboardProviderBadge = document.getElementById('dashboard-provider-badge');
const btnAnalyzeAllDashboard = document.getElementById('btn-analyze-all-dashboard');
const dashboardSearchInput = document.getElementById('dashboard-search');
const dashboardFilters = document.getElementById('dashboard-filters');
const kpiTotalGroups = document.getElementById('kpi-total-groups');
const kpiAnalyzedGroups = document.getElementById('kpi-analyzed-groups');
const kpiStopperGroups = document.getElementById('kpi-stopper-groups');
const kpiPendingGroups = document.getElementById('kpi-pending-groups');

// Elementos del DOM - Grupos y Configuración
const groupsSearchInput = document.getElementById('groups-search');
const groupsDirectoryList = document.getElementById('groups-directory-list');
const btnGroupsSelectAll = document.getElementById('btn-groups-select-all');
const settingsConnectionStatus = document.getElementById('settings-connection-status');
const settingsAccountName = document.getElementById('settings-account-name');
const settingsAccountWid = document.getElementById('settings-account-wid');
const settingsAiProvider = document.getElementById('settings-ai-provider');
const btnSettingsConnect = document.getElementById('btn-settings-connect');
const btnSettingsDisconnect = document.getElementById('btn-settings-disconnect');
const settingAutoAnalyze = document.getElementById('setting-auto-analyze');
const settingMessageLimit = document.getElementById('setting-message-limit');
const settingAutoLimit = document.getElementById('setting-auto-limit');

const searchInput = document.getElementById('search-input');
const chatListContainer = document.getElementById('chat-list');

const placeholderView = document.getElementById('placeholder-view');
const conversationView = document.getElementById('conversation-view');
const chatHeaderName = document.getElementById('chat-header-name');
const chatHeaderAvatar = document.getElementById('chat-header-avatar');
const messagesContainer = document.getElementById('messages-container');
const messageForm = document.getElementById('message-form');
const messageInput = document.getElementById('message-input');
const sendError = document.getElementById('send-error');
const toastContainer = document.getElementById('toast-container');
const mediaInput = document.getElementById('media-input');
const btnAttach = document.getElementById('btn-attach');
const attachmentName = document.getElementById('attachment-name');

const qrModal = document.getElementById('qr-modal');
const qrImage = document.getElementById('qr-image');
const qrSpinner = document.getElementById('qr-spinner');
const qrStatusMsg = document.getElementById('qr-status-msg');
const btnCloseQr = document.getElementById('btn-close-qr');

// Elementos del Modal de Resumen con IA
const btnGenerateSummary = document.getElementById('btn-generate-summary');
const summaryModal = document.getElementById('summary-modal');
const btnCloseSummary = document.getElementById('btn-close-summary');
const summaryLoading = document.getElementById('summary-loading');
const summaryContent = document.getElementById('summary-content');
const summaryError = document.getElementById('summary-error');
const summaryProviderName = document.getElementById('summary-provider-name');
const summaryProviderTag = document.getElementById('summary-provider-tag');
const summaryTopic = document.getElementById('summary-topic');
const summaryParticipants = document.getElementById('summary-participants');
const summaryPending = document.getElementById('summary-pending');
const summaryDate = document.getElementById('summary-date');
const summaryRawText = document.getElementById('summary-raw-text');
const btnCopySummary = document.getElementById('btn-copy-summary');

/**
 * Formatea una marca de tiempo en formato legible para chats (HH:mm o fecha)
 */
function formatTime(timestamp) {
    if (!timestamp) return '';
    const date = new Date(timestamp);
    const now = new Date();
    
    // Si es hoy, mostrar hora:minutos
    if (date.toDateString() === now.toDateString()) {
        return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    }
    
    // Si fue en los últimos 6 días, mostrar día de la semana
    const diffDays = Math.floor((now - date) / (1000 * 60 * 60 * 24));
    if (diffDays < 7) {
        return date.toLocaleDateString([], { weekday: 'short' });
    }
    
    // Si es más antiguo, mostrar fecha DD/MM/AA
    return date.toLocaleDateString([], { day: '2-digit', month: '2-digit', year: '2-digit' });
}

/**
 * Obtiene iniciales para el avatar
 */
function getInitials(name) {
    if (!name || name.includes('@lid')) return '👤';
    const cleanName = name.replace(/[^a-zA-Z0-9\sáéíóúÁÉÍÓÚñÑ+]/g, '').trim();
    if (!cleanName) return '👤';
    const words = cleanName.split(/\s+/);
    if (words.length === 1) return words[0].substring(0, 2).toUpperCase();
    return (words[0][0] + words[1][0]).toUpperCase();
}

/**
 * Formatea fecha y hora completa para tarjetas operativas del Dashboard
 */
function formatActivityDate(timestamp) {
    if (!timestamp) return 'Sin registro';
    const date = new Date(timestamp);
    const now = new Date();
    const timePart = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

    if (date.toDateString() === now.toDateString()) {
        return `Hoy, ${timePart}`;
    }

    const yesterday = new Date(now);
    yesterday.setDate(now.getDate() - 1);
    if (date.toDateString() === yesterday.toDateString()) {
        return `Ayer, ${timePart}`;
    }

    return `${date.toLocaleDateString([], { day: '2-digit', month: '2-digit', year: '2-digit' })}, ${timePart}`;
}

/**
 * Cambia la vista activa dentro de la barra lateral permanente
 */
function setActiveView(viewName) {
    if (!workspaceViews[viewName]) return;
    activeView = viewName;

    navButtons.forEach(btn => {
        btn.classList.toggle('active', btn.dataset.view === viewName);
    });

    Object.entries(workspaceViews).forEach(([key, section]) => {
        section.classList.toggle('hidden', key !== viewName);
    });
}

function updateProviderBadges() {
    if (dashboardProviderBadge) {
        dashboardProviderBadge.textContent = activeProviderName === 'GeminiProvider'
            ? 'IA: Google Gemini'
            : `IA: ${activeProviderName}`;
    }
    if (settingsAiProvider) {
        settingsAiProvider.textContent = activeProviderName === 'GeminiProvider'
            ? 'GeminiProvider (Google Gemini Activo)'
            : `${activeProviderName} (Simulado)`;
    }
}

function updateNavBadges() {
    const monitored = dashboardGroups.filter(g => !excludedGroupIds.has(g.id));
    const stopperCount = monitored.filter(g => Array.isArray(g.summary?.stoppers) && g.summary.stoppers.length > 0).length;

    if (navBadgeStoppers) {
        navBadgeStoppers.textContent = String(stopperCount);
        navBadgeStoppers.classList.toggle('hidden', stopperCount === 0);
    }

    if (navBadgeGroups) {
        navBadgeGroups.textContent = String(dashboardGroups.length);
        navBadgeGroups.classList.toggle('hidden', dashboardGroups.length === 0);
    }

    if (navBadgeUnread) {
        const totalUnread = chats.reduce((acc, chat) => acc + (chat.unreadCount || 0), 0);
        navBadgeUnread.textContent = totalUnread > 99 ? '99+' : String(totalUnread);
        navBadgeUnread.classList.toggle('hidden', totalUnread === 0);
    }
}

function syncSettingsUI(state) {
    if (settingsConnectionStatus) {
        const labels = {
            connected: '🟢 Conectado',
            connecting: '🟡 Conectando...',
            disconnected: '🔴 Desconectado'
        };
        settingsConnectionStatus.textContent = labels[state?.status || currentStatus] || 'Desconectado';
    }
    if (settingsAccountName) {
        settingsAccountName.textContent = state?.info?.pushname || (currentStatus === 'connected' ? 'Usuario de WhatsApp' : '-');
    }
    if (settingsAccountWid) {
        settingsAccountWid.textContent = state?.info?.wid || '-';
    }
    if (btnSettingsConnect && btnSettingsDisconnect) {
        const isDisconnected = (state?.status || currentStatus) === 'disconnected';
        btnSettingsConnect.classList.toggle('hidden', !isDisconnected);
        btnSettingsDisconnect.classList.toggle('hidden', isDisconnected);
    }
    if (settingAutoAnalyze) settingAutoAnalyze.checked = userPrefs.autoAnalyze;
    if (settingMessageLimit) settingMessageLimit.value = String(userPrefs.messageLimit);
    if (settingAutoLimit) settingAutoLimit.value = String(userPrefs.autoLimit);
    updateProviderBadges();
}

/**
 * Muestra una notificación discreta (toast) en la esquina inferior derecha.
 * Evita duplicados visibles y limita la cantidad de avisos simultáneos.
 */
function showToast(message, type = 'info', duration) {
    if (!toastContainer) return;
    const text = String(message || '').trim();
    if (!text) return;

    const toastType = ['info', 'success', 'error'].includes(type) ? type : 'info';
    const alreadyVisible = [...toastContainer.querySelectorAll('.toast:not(.toast-hide)')]
        .some(toast => toast.dataset.message === text && toast.dataset.type === toastType);
    if (alreadyVisible) return;

    const toast = document.createElement('div');
    toast.className = `toast toast-${toastType}`;
    toast.dataset.message = text;
    toast.dataset.type = toastType;
    toast.setAttribute('role', toastType === 'error' ? 'alert' : 'status');

    const icon = document.createElement('span');
    icon.className = 'toast-icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.textContent = toastType === 'error' ? 'x' : toastType === 'success' ? 'v' : 'i';

    const messageEl = document.createElement('span');
    messageEl.className = 'toast-message';
    messageEl.textContent = text;

    const closeButton = document.createElement('button');
    closeButton.type = 'button';
    closeButton.className = 'toast-close';
    closeButton.setAttribute('aria-label', 'Cerrar notificación');
    closeButton.textContent = 'x';

    let timeoutId = null;
    const dismiss = () => {
        if (timeoutId) clearTimeout(timeoutId);
        toast.classList.add('toast-hide');
        toast.addEventListener('animationend', () => toast.remove(), { once: true });
        setTimeout(() => toast.remove(), 300);
    };
    closeButton.addEventListener('click', dismiss);

    toast.append(icon, messageEl, closeButton);
    toastContainer.appendChild(toast);

    const visibleToasts = toastContainer.querySelectorAll('.toast:not(.toast-hide)');
    if (visibleToasts.length > 4) visibleToasts[0].remove();

    const defaultDuration = toastType === 'error' ? 6000 : 4000;
    const ms = typeof duration === 'number' ? duration : defaultDuration;
    if (ms > 0) timeoutId = setTimeout(dismiss, ms);
}

/**
 * Si el socket se reconectó y WhatsApp está conectado, recupera chats y el chat activo.
 * Evita solicitudes repetidas mediante un estado pendiente y un límite de frecuencia.
 */
function attemptReconnectResync() {
    if (!reconnectResyncPendingAt) return;

    if (Date.now() - reconnectResyncPendingAt > RECONNECT_RESYNC_MAX_WAIT_MS) {
        reconnectResyncPendingAt = 0;
        return;
    }

    if (!socket.connected || currentStatus !== 'connected') return;

    const now = Date.now();
    const throttled = now - lastReconnectResyncAt < RECONNECT_RESYNC_THROTTLE_MS;
    reconnectResyncPendingAt = 0;

    // El throttling solo limita chats/dashboard; el chat activo se recupera siempre
    // con syncActiveChatMessages, que evita solicitudes simultáneas duplicadas.
    if (!throttled) {
        lastReconnectResyncAt = now;
        socket.emit('get_chats');
        if (dashboardGroups.length === 0) {
            socket.emit('get_dashboard_groups');
        }
    }

    if (activeChatId) {
        syncActiveChatMessages(true);
    }
}

function clearSessionUIState() {
    chats = [];
    dashboardGroups = [];
    chatMessagesCache.clear();
    activeChatId = null;
    currentChatMessages = [];
    messagesLoadingChatId = null;
    hasOlderMessages = false;
    olderMessagesLoading = false;
    autoAnalysisTriggeredForSession = false;
    dashboardBatchInFlight = false;
    renderChats();
    renderDashboard();
    renderGroupsDirectory();
    updateNavBadges();
    conversationView.classList.add('hidden');
    placeholderView.classList.remove('hidden');
}

function syncActiveChatMessages(silent = false) {
    if (!activeChatId || !socket.connected || currentStatus !== 'connected') return;
    if (messagesLoadingChatId === activeChatId) return;
    messagesLoadingChatId = activeChatId;
    if (!silent && currentChatMessages.length === 0) {
        messagesContainer.innerHTML = '<div class="messages-loading">Cargando mensajes de la conversación...</div>';
    }
    socket.emit('get_messages', activeChatId);
}

/**
 * Actualiza los indicadores visuales de estado de conexión
 */
function updateConnectionUI(state) {
    const prev = previousStatus;
    currentStatus = state.status;
    previousStatus = state.status;

    // Quitar clases anteriores
    statusDot.className = 'status-dot';
    statusText.title = '';

    switch (state.status) {
        case 'connected':
            statusDot.classList.add('status-connected');
            statusText.textContent = 'Conectado';
            btnConnect.classList.add('hidden');
            btnDisconnect.classList.remove('hidden');
            hideQRModal();
            if (state.info && state.info.pushname) {
                userDisplayName.textContent = state.info.pushname;
            } else {
                userDisplayName.textContent = 'WhatsApp Web';
            }

            // Dashboard es la vista predeterminada después del inicio de sesión
            if (prev !== 'connected') {
                autoAnalysisTriggeredForSession = false;
                setActiveView('dashboard');
            }
            break;

        case 'connecting':
            statusDot.classList.add('status-connecting');
            statusText.textContent = state.message || 'Conectando...';
            btnConnect.classList.add('hidden');
            btnDisconnect.classList.remove('hidden');

            // Si hay un código QR disponible, mostrarlo en el modal
            if (state.qrCode) {
                showQRModal(state.qrCode);
            } else {
                showQRModal(null, state.message || 'Iniciando sesión segura...');
            }
            break;

        case 'disconnected':
        default:
            statusDot.classList.add('status-disconnected');
            statusText.textContent = state.error || state.message || 'Desconectado';
            statusText.title = state.error || state.message || '';
            btnConnect.classList.remove('hidden');
            btnDisconnect.classList.add('hidden');
            userDisplayName.textContent = 'WhatsApp';
            autoAnalysisTriggeredForSession = false;
            dashboardGroups = [];
            hideQRModal();
            if (state.loggedOut) {
                clearSessionUIState();
            }
            break;
    }

    syncSettingsUI(state);
    renderDashboard();
    renderGroupsDirectory();
    updateNavBadges();
}

/**
 * Muestra el modal con el código QR o spinner de carga
 */
function showQRModal(qrCodeUrl, customMsg) {
    qrModal.classList.remove('hidden');
    const qrProgressFill = document.getElementById('qr-progress-fill');
    if (qrCodeUrl) {
        qrImage.onload = () => {
            qrImage.classList.remove('hidden');
            qrSpinner.classList.add('hidden');
        };
        qrImage.onerror = () => {
            qrImage.classList.add('hidden');
            qrSpinner.classList.remove('hidden');
            qrStatusMsg.textContent = 'No se pudo cargar el código QR. Intenta conectar de nuevo.';
        };
        if (qrImage.getAttribute('src') !== qrCodeUrl || !qrImage.complete || !qrImage.naturalWidth) {
            qrImage.src = qrCodeUrl;
        } else {
            qrImage.onload();
        }
    } else {
        qrImage.classList.add('hidden');
        qrSpinner.classList.remove('hidden');
        if (qrProgressFill) qrProgressFill.style.width = '15%';
        if (customMsg) {
            qrStatusMsg.textContent = customMsg;
        }
    }
}

/**
 * Oculta el modal de código QR
 */
function hideQRModal() {
    qrModal.classList.add('hidden');
    qrImage.classList.add('hidden');
    qrSpinner.classList.remove('hidden');
}

/**
 * Renderiza la lista de conversaciones en el panel lateral
 */
function renderChats() {
    const searchTerm = searchInput.value.toLowerCase().trim();
    const filteredChats = chats.filter(chat => {
        const nameMatch = (chat.name || '').toLowerCase().includes(searchTerm);
        const lastMsgMatch = (chat.lastMessage || '').toLowerCase().includes(searchTerm);
        return nameMatch || lastMsgMatch;
    });

    if (filteredChats.length === 0) {
        if (currentStatus !== 'connected') {
            chatListContainer.innerHTML = `
                <div class="empty-state-list">
                    <p>No hay conexión activa.</p>
                    <p class="sub-tip">Haz clic en <strong>Conectar</strong> para vincular tu WhatsApp.</p>
                </div>
            `;
        } else {
            chatListContainer.innerHTML = `
                <div class="empty-state-list">
                    <p>No se encontraron conversaciones.</p>
                </div>
            `;
        }
        return;
    }

    const fragment = document.createDocumentFragment();
    filteredChats.forEach(chat => {
        const item = document.createElement('div');
        item.className = `chat-item ${chat.id === activeChatId ? 'active' : ''}`;
        item.dataset.chatId = chat.id;

        const initials = getInitials(chat.name);
        const timeDisplay = formatTime(chat.timestamp);

        item.innerHTML = `
            <div class="chat-avatar">${initials}</div>
            <div class="chat-details">
                <div class="chat-top-row">
                    <span class="chat-name">${escapeHTML(chat.name)}</span>
                    <span class="chat-time">${timeDisplay}</span>
                </div>
                <div class="chat-bottom-row">
                    <span class="chat-last-message">${escapeHTML(chat.lastMessage || '')}</span>
                    ${chat.unreadCount > 0 ? `<span class="unread-badge">${chat.unreadCount}</span>` : ''}
                </div>
            </div>
        `;

        fragment.appendChild(item);
    });
    chatListContainer.replaceChildren(fragment);
}

/**
 * Selecciona una conversación y carga sus mensajes
 */
function selectChat(chat) {
    if (messagesLoadingChatId === chat.id) return;
    const cached = chatMessagesCache.get(chat.id);
    hasOlderMessages = Boolean(cached?.hasMore);
    olderMessagesLoading = false;
    activeChatId = chat.id;
    currentChatMessages = cached?.messages ? [...cached.messages] : [];
    sendError.textContent = '';

    // Actualizar clase activa en la lista
    document.querySelectorAll('.chat-item').forEach(el => {
        el.classList.toggle('active', el.dataset.chatId === chat.id);
    });

    // Actualizar cabecera de la conversación
    chatHeaderName.textContent = chat.name;
    chatHeaderAvatar.textContent = getInitials(chat.name);

    // Cambiar vista de placeholder a conversación activa
    placeholderView.classList.add('hidden');
    conversationView.classList.remove('hidden');

    if (currentChatMessages.length > 0) {
        renderMessages(currentChatMessages);
    } else {
        messagesContainer.innerHTML = '<div class="messages-loading">Cargando mensajes de la conversación...</div>';
    }

    if (!socket.connected || currentStatus !== 'connected') {
        if (currentChatMessages.length === 0) {
            messagesContainer.innerHTML = '<div class="messages-loading">WhatsApp está desconectado. Reconecta para cargar los mensajes.</div>';
        }
        return;
    }

    messagesLoadingChatId = chat.id;
    socket.emit('get_messages', chat.id);
}

/**
 * Renderiza los mensajes dentro de la conversación activa
 */
function renderMessages(messages) {
    messagesContainer.innerHTML = '';

    if (!messages || messages.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'messages-loading';
        empty.textContent = 'No hay mensajes recientes en esta conversación.';
        messagesContainer.appendChild(empty);
        return;
    }

    updateOlderMessagesButton();
    messages.forEach(msg => {
        appendMessageBubble(msg, false);
    });

    // Desplazar al último mensaje (abajo)
    scrollToBottom();
}

function updateOlderMessagesButton() {
    let button = messagesContainer.querySelector('.load-older-messages');
    if (!hasOlderMessages) {
        button?.remove();
        return;
    }
    if (!button) {
        button = document.createElement('button');
        button.className = 'load-older-messages';
        button.addEventListener('click', () => {
            if (olderMessagesLoading || !activeChatId) return;
            olderMessagesLoading = true;
            button.disabled = true;
            button.textContent = 'Cargando mensajes anteriores...';
            socket.emit('load_older_messages', { chatId: activeChatId, offset: currentChatMessages.length });
        });
        messagesContainer.prepend(button);
    }
    button.disabled = olderMessagesLoading;
    button.textContent = olderMessagesLoading ? 'Cargando mensajes anteriores...' : 'Cargar mensajes anteriores';
}

/**
 * Añade una burbuja de mensaje individual al contenedor
 */
function appendMessageBubble(msg, shouldScroll = true, prepend = false) {
    const isOut = msg.fromMe;
    const bubble = document.createElement('div');
    bubble.className = `message-bubble ${isOut ? 'message-out' : 'message-in'}`;
    bubble.dataset.msgId = msg.id;

    const formattedTime = msg.timestamp 
        ? new Date(msg.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) 
        : '';

    bubble.innerHTML = `
        <div class="message-body">${escapeHTML(msg.body || '')}</div>
        <div class="message-meta">
            <span class="message-time">${formattedTime}</span>
            ${isOut ? '<span class="message-ticks">vv</span>' : ''}
        </div>
    `;

    if (prepend) {
        const firstMessage = messagesContainer.querySelector('.message-bubble');
        messagesContainer.insertBefore(bubble, firstMessage || null);
    } else {
        messagesContainer.appendChild(bubble);
    }

    if (msg.hasMedia) {
        const loadMedia = document.createElement('button');
        loadMedia.className = 'media-load-button';
        loadMedia.textContent = `Cargar ${msg.mediaFilename || 'archivo multimedia'}`;
        loadMedia.dataset.chatId = msg.chatId;
        loadMedia.dataset.messageId = msg.id;
        const body = bubble.querySelector('.message-body');
        body.appendChild(document.createElement('br'));
        body.appendChild(loadMedia);
    }

    if (shouldScroll) {
        scrollToBottom();
    }
}

/**
 * Desplaza suavemente el panel de mensajes hacia el final
 */
function scrollToBottom() {
    messagesContainer.scrollTop = messagesContainer.scrollHeight;
}

/**
 * Escapar texto para prevenir inyecciones HTML en el navegador
 */
function escapeHTML(str) {
    if (!str) return '';
    return str
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
}

/* =====================================
   DASHBOARD OPERATIVO Y GRUPOS
   ===================================== */

const ANALYSIS_STATUS_META = {
    completed: { label: 'Actualizado', className: 'analysis-completed' },
    analyzing: { label: 'Analizando...', className: 'analysis-analyzing' },
    outdated: { label: 'Cambios recientes', className: 'analysis-outdated' },
    pending: { label: 'Pendiente', className: 'analysis-pending' },
    empty: { label: 'Sin texto reciente', className: 'analysis-empty' },
    error: { label: 'Error', className: 'analysis-error' }
};

function getAnalysisStatusMeta(status) {
    return ANALYSIS_STATUS_META[status] || ANALYSIS_STATUS_META.pending;
}

function formatRecentCountLabel(group) {
    if (typeof group.recentMessagesCount === 'number') {
        const suffix = group.hasMoreRecentMessages ? '+' : '';
        return `${group.recentMessagesCount}${suffix} mensajes recientes`;
    }
    return group.unreadCount > 0 ? `${group.unreadCount} sin leer` : 'Por contar';
}

function openGroupConversation(groupId) {
    setActiveView('whatsapp');
    const targetChat = chats.find(c => c.id === groupId) || (() => {
        const group = dashboardGroups.find(g => g.id === groupId);
        return group ? { id: group.id, name: group.name } : null;
    })();
    if (targetChat) {
        selectChat(targetChat);
    }
}

function renderSummaryModalContent(summary, provider) {
    summaryLoading.classList.add('hidden');
    summaryError.classList.add('hidden');
    summaryContent.classList.remove('hidden');

    summaryProviderName.textContent = provider || activeProviderName || 'MockSummaryProvider';
    if (summaryProviderTag) {
        if ((provider || activeProviderName) === 'GeminiProvider') {
            summaryProviderTag.textContent = 'Google Gemini (Real)';
            summaryProviderTag.className = 'badge-tag badge-tag-gemini';
        } else {
            summaryProviderTag.textContent = 'Simulado';
            summaryProviderTag.className = 'badge-tag';
        }
    }

    summaryTopic.textContent = summary.topic || '-';
    const participantsList = Array.isArray(summary.participants)
        ? summary.participants.join(', ')
        : (summary.participants || '-');
    summaryParticipants.textContent = participantsList || '-';
    summaryPending.textContent = summary.pendingTasks || '-';
    summaryDate.textContent = summary.detectedDates || '-';

    summaryRawText.replaceChildren();
    const stoppers = Array.isArray(summary.stoppers) ? summary.stoppers : [];
    summaryRawText.parentElement.classList.toggle('summary-clear', stoppers.length === 0);
    (stoppers.length ? stoppers : ['Hurra, no hay Stoppers. Por ahora']).forEach(stopper => {
        const item = document.createElement('li');
        item.textContent = stopper;
        summaryRawText.appendChild(item);
    });
}

function openGroupSummaryModal(group) {
    if (!group?.summary) return;
    summaryModal.classList.remove('hidden');
    renderSummaryModalContent(group.summary, group.provider || activeProviderName);
}

function analyzeSingleGroup(groupId, force = true) {
    if (!groupId || currentStatus !== 'connected') return;
    socket.emit('analyze_group', {
        groupId,
        force,
        messageLimit: userPrefs.messageLimit
    }, (res) => {
        if (res && res.ok && res.group) {
            upsertDashboardGroup(res.group);
        }
    });
}

function analyzeDashboardBatch(groupIds, force = false) {
    if (currentStatus !== 'connected' || dashboardBatchInFlight) return;
    if (!Array.isArray(groupIds) || groupIds.length === 0) return;

    dashboardBatchInFlight = true;
    if (btnAnalyzeAllDashboard) {
        btnAnalyzeAllDashboard.disabled = true;
        btnAnalyzeAllDashboard.querySelector('span').textContent = 'Analizando grupos...';
    }

    socket.emit('analyze_dashboard_groups', {
        groupIds,
        force,
        messageLimit: userPrefs.messageLimit
    }, () => {
        dashboardBatchInFlight = false;
        if (btnAnalyzeAllDashboard) {
            btnAnalyzeAllDashboard.disabled = false;
            btnAnalyzeAllDashboard.querySelector('span').textContent = '↻ Analizar grupos';
        }
    });
}

function triggerAutoAnalysisIfNeeded() {
    if (!userPrefs.autoAnalyze || autoAnalysisTriggeredForSession || currentStatus !== 'connected') return;
    const monitored = dashboardGroups.filter(g => !excludedGroupIds.has(g.id));
    const pending = monitored.filter(g => g.analysisStatus === 'pending');
    if (pending.length === 0) {
        if (monitored.length > 0) autoAnalysisTriggeredForSession = true;
        return;
    }

    autoAnalysisTriggeredForSession = true;
    const maxCount = userPrefs.autoLimit === 'all' ? pending.length : Number(userPrefs.autoLimit) || 10;
    const targetIds = pending.slice(0, maxCount).map(g => g.id);
    analyzeDashboardBatch(targetIds, false);
}

function upsertDashboardGroup(updatedGroup) {
    if (!updatedGroup || !updatedGroup.id) return;
    const idx = dashboardGroups.findIndex(g => g.id === updatedGroup.id);
    if (idx >= 0) {
        dashboardGroups[idx] = { ...dashboardGroups[idx], ...updatedGroup };
    } else {
        dashboardGroups.push(updatedGroup);
    }
    dashboardGroups.sort((a, b) => (b.lastActivity || 0) - (a.lastActivity || 0));
    renderDashboard();
    renderGroupsDirectory();
    updateNavBadges();
}

function renderDashboard() {
    if (!dashboardGroupsGrid) return;

    const isConnected = currentStatus === 'connected';
    dashboardAuthBanner?.classList.toggle('hidden', isConnected);
    dashboardKpis?.classList.toggle('hidden', !isConnected);
    dashboardToolbar?.classList.toggle('hidden', !isConnected);
    dashboardGroupsGrid.classList.toggle('hidden', !isConnected);
    btnAnalyzeAllDashboard?.classList.toggle('hidden', !isConnected);

    if (!isConnected) return;

    const monitoredGroups = dashboardGroups.filter(g => !excludedGroupIds.has(g.id));
    const analyzedCount = monitoredGroups.filter(g => g.analysisStatus === 'completed' || g.analysisStatus === 'empty').length;
    const stoppersCount = monitoredGroups.filter(g => Array.isArray(g.summary?.stoppers) && g.summary.stoppers.length > 0).length;
    const pendingCount = monitoredGroups.filter(g => ['pending', 'outdated', 'analyzing'].includes(g.analysisStatus)).length;

    if (kpiTotalGroups) kpiTotalGroups.textContent = String(monitoredGroups.length);
    if (kpiAnalyzedGroups) kpiAnalyzedGroups.textContent = String(analyzedCount);
    if (kpiStopperGroups) kpiStopperGroups.textContent = String(stoppersCount);
    if (kpiPendingGroups) kpiPendingGroups.textContent = String(pendingCount);

    const term = (dashboardSearchInput?.value || '').toLowerCase().trim();
    const filtered = monitoredGroups.filter(group => {
        if (dashboardFilter === 'stoppers') {
            if (!Array.isArray(group.summary?.stoppers) || group.summary.stoppers.length === 0) return false;
        } else if (dashboardFilter === 'active') {
            if ((group.recentMessagesCount || 0) === 0 && group.unreadCount === 0 && !group.lastMessage) return false;
        } else if (dashboardFilter === 'pending') {
            if (!['pending', 'outdated', 'analyzing', 'error'].includes(group.analysisStatus)) return false;
        }

        if (!term) return true;
        const searchable = [
            group.name,
            group.summary?.topic,
            group.summary?.pendingTasks,
            ...(group.summary?.stoppers || []),
            ...(group.summary?.participants || [])
        ].filter(Boolean).join(' ').toLowerCase();

        return searchable.includes(term);
    });

    if (filtered.length === 0) {
        dashboardGroupsGrid.innerHTML = `
            <div class="empty-state-list" style="grid-column: 1 / -1;">
                <p>${monitoredGroups.length === 0 ? 'No hay grupos monitoreados o detectados.' : 'Ningún grupo coincide con el filtro actual.'}</p>
                <p class="sub-tip">${monitoredGroups.length === 0 ? 'Revisa la pestaña Grupos para habilitar grupos en el Dashboard.' : 'Prueba limpiando la búsqueda o seleccionando "Todos".'}</p>
            </div>
        `;
        return;
    }

    const fragment = document.createDocumentFragment();
    filtered.forEach(group => {
        const stoppers = Array.isArray(group.summary?.stoppers) ? group.summary.stoppers : [];
        const hasStoppers = stoppers.length > 0;
        const isClear = group.analysisStatus === 'completed' && !hasStoppers;
        const statusMeta = getAnalysisStatusMeta(group.analysisStatus);

        const card = document.createElement('article');
        card.className = `group-card ${hasStoppers ? 'has-stoppers' : (isClear ? 'is-clear' : '')}`;
        card.dataset.groupId = group.id;

        let summaryHTML = '';
        if (group.summary) {
            const participantsText = Array.isArray(group.summary.participants) && group.summary.participants.length > 0
                ? group.summary.participants.slice(0, 4).join(', ') + (group.summary.participants.length > 4 ? ` +${group.summary.participants.length - 4}` : '')
                : 'Sin participantes activos';

            const stoppersBlock = hasStoppers
                ? `<div class="group-summary-stoppers">
                        <strong>⛔ ${stoppers.length} ${stoppers.length === 1 ? 'Stopper detectado' : 'Stoppers detectados'}</strong>
                        <ul>${stoppers.slice(0, 2).map(s => `<li>${escapeHTML(s)}</li>`).join('')}</ul>
                   </div>`
                : `<div class="group-summary-clear">v Sin stoppers bloqueantes</div>`;

            summaryHTML = `
                <div class="group-summary-topic">${escapeHTML(group.summary.topic || 'Sin resumen disponible')}</div>
                <div class="group-summary-pending"><strong>Pendientes:</strong> ${escapeHTML(group.summary.pendingTasks || 'Ninguno')}</div>
                ${stoppersBlock}
                <div class="group-summary-people">
                    <span>👥 ${escapeHTML(participantsText)}</span>
                    <span>📅 ${escapeHTML(group.summary.detectedDates || 'No especificada')}</span>
                </div>
            `;
        } else if (group.analysisStatus === 'analyzing') {
            summaryHTML = `<div class="group-card-placeholder">Analizando mensajes recientes con IA...</div>`;
        } else if (group.analysisStatus === 'error') {
            summaryHTML = `<div class="group-card-error">${escapeHTML(group.error || 'No se pudo generar el resumen.')}</div>`;
        } else if (group.analysisStatus === 'empty') {
            summaryHTML = `<div class="group-card-placeholder">No se encontraron mensajes de texto recientes para resumir.</div>`;
        } else {
            summaryHTML = `<div class="group-card-placeholder">Pendiente de análisis. Pulsa actualizar para generar el resumen del grupo.</div>`;
        }

        card.innerHTML = `
            <div class="group-card-header">
                <div class="group-card-title-wrap">
                    <div class="group-card-avatar">${getInitials(group.name)}</div>
                    <div class="group-card-title-box">
                        <h3 class="group-card-title" title="${escapeHTML(group.name)}">${escapeHTML(group.name)}</h3>
                    </div>
                </div>
                <span class="analysis-badge ${statusMeta.className}">${statusMeta.label}</span>
            </div>

            <div class="group-card-meta-row">
                <span class="group-meta-item">💬 ${escapeHTML(formatRecentCountLabel(group))}</span>
                <span class="group-meta-item">🕒 ${escapeHTML(formatActivityDate(group.lastActivity))}</span>
                ${group.unreadCount > 0 ? `<span class="unread-badge">${group.unreadCount}</span>` : ''}
            </div>

            <div class="group-card-summary">${summaryHTML}</div>

            <div class="group-card-footer">
                <button type="button" class="btn-primary btn-compact" data-action="open-chat">
                    <span>Ver conversación</span>
                </button>
                <div class="group-card-footer-actions">
                    ${group.summary ? `<button type="button" class="btn-secondary btn-compact" data-action="view-detail" title="Ver detalle y copiar">Detalle</button>` : ''}
                    <button type="button" class="btn-secondary btn-compact" data-action="analyze-group" title="Actualizar análisis con IA" ${group.analysisStatus === 'analyzing' ? 'disabled' : ''}>↻</button>
                </div>
            </div>
        `;

        fragment.appendChild(card);
    });

    dashboardGroupsGrid.replaceChildren(fragment);
}

function renderGroupsDirectory() {
    if (!groupsDirectoryList) return;

    if (currentStatus !== 'connected') {
        groupsDirectoryList.innerHTML = `
            <div class="empty-state-list">
                <p>Conecta tu cuenta de WhatsApp para listar los grupos detectados.</p>
            </div>
        `;
        return;
    }

    const term = (groupsSearchInput?.value || '').toLowerCase().trim();
    const filtered = dashboardGroups.filter(g => !term || (g.name || '').toLowerCase().includes(term));

    if (filtered.length === 0) {
        groupsDirectoryList.innerHTML = `
            <div class="empty-state-list">
                <p>${dashboardGroups.length === 0 ? 'No se detectaron grupos en tu cuenta.' : 'No hay grupos que coincidan con tu búsqueda.'}</p>
            </div>
        `;
        return;
    }

    const fragment = document.createDocumentFragment();
    filtered.forEach(group => {
        const isMonitored = !excludedGroupIds.has(group.id);
        const statusMeta = getAnalysisStatusMeta(group.analysisStatus);
        const row = document.createElement('div');
        row.className = 'group-dir-row';
        row.dataset.groupId = group.id;

        row.innerHTML = `
            <div class="group-dir-left">
                <input type="checkbox" class="group-dir-check" data-action="toggle-monitor" ${isMonitored ? 'checked' : ''} title="Mostrar en Dashboard">
                <div class="group-dir-info">
                    <span class="group-dir-name">${escapeHTML(group.name)}</span>
                    <span class="group-dir-sub">${escapeHTML(formatRecentCountLabel(group))} · Última actividad: ${escapeHTML(formatActivityDate(group.lastActivity))}</span>
                </div>
            </div>
            <div class="group-dir-actions">
                <span class="analysis-badge ${statusMeta.className}">${statusMeta.label}</span>
                <button type="button" class="btn-secondary btn-compact" data-action="analyze-group" ${group.analysisStatus === 'analyzing' ? 'disabled' : ''}>Analizar</button>
                <button type="button" class="btn-primary btn-compact" data-action="open-chat">Ver conversación</button>
            </div>
        `;

        fragment.appendChild(row);
    });

    groupsDirectoryList.replaceChildren(fragment);
}

/* =====================================
   MANEJO DE EVENTOS DE SOCKET.IO
   ===================================== */

socket.on('connect', () => {
    messagesLoadingChatId = null;
    olderMessagesLoading = false;

    // En la primera conexión no resincronizamos: el servidor envía el estado
    // y la caché al abrir el socket. Solo actuamos tras una desconexión real.
    if (sawSocketDisconnect) {
        sawSocketDisconnect = false;
        reconnectResyncPendingAt = Date.now();
        showToast('Conexión con el servidor restablecida.', 'success');
    }
});

socket.on('disconnect', () => {
    messagesLoadingChatId = null;
    olderMessagesLoading = false;
    sawSocketDisconnect = true;
});

document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || !socket.connected || currentStatus !== 'connected') return;
    if (chats.length === 0) {
        socket.emit('get_chats');
    }
    if (dashboardGroups.length === 0) {
        socket.emit('get_dashboard_groups');
    }
    if (activeChatId) {
        syncActiveChatMessages(true);
    }
});

// Cambio de estado de la conexión
socket.on('status_change', (state) => {
    console.log('Cambio de estado:', state);
    updateConnectionUI(state);
    attemptReconnectResync();
});

// Errores enviados por el servidor: mostrarlos al usuario.
socket.on('error_message', (message) => {
    const text = typeof message === 'string' && message.trim()
        ? message.trim()
        : 'Ocurrió un error inesperado.';
    showToast(text, 'error');
});

socket.on('dashboard_config', (config) => {
    if (config?.provider) {
        activeProviderName = config.provider;
        updateProviderBadges();
    }
});

socket.on('dashboard_groups', (payload) => {
    if (payload?.provider) {
        activeProviderName = payload.provider;
        updateProviderBadges();
    }
    dashboardGroups = Array.isArray(payload?.groups) ? payload.groups : [];
    renderDashboard();
    renderGroupsDirectory();
    updateNavBadges();
    triggerAutoAnalysisIfNeeded();
});

socket.on('group_summary_update', (updatedGroup) => {
    upsertDashboardGroup(updatedGroup);
});

// Progreso de carga interna de WhatsApp Web
socket.on('loading_progress', (data) => {
    const qrProgressFill = document.getElementById('qr-progress-fill');
    if (qrProgressFill && typeof data.percent === 'number') {
        qrProgressFill.style.width = `${Math.min(Math.max(data.percent, 15), 100)}%`;
    }
    if (qrStatusMsg && typeof data.percent === 'number') {
        qrStatusMsg.textContent = `Cargando WhatsApp Web: ${data.percent}%`;
    }
});

// Lista de chats recibida o actualizada
socket.on('chats_list', (newChats) => {
    chats = newChats;
    renderChats();
    updateNavBadges();
});

// Lista de mensajes de la conversación activa
socket.on('messages_list', (data) => {
    if (data.chatId === messagesLoadingChatId) messagesLoadingChatId = null;
    if (data.error) {
        if (data.chatId === activeChatId && currentChatMessages.length === 0) {
            const errorEl = document.createElement('div');
            errorEl.className = 'messages-loading';
            errorEl.textContent = data.error;
            messagesContainer.replaceChildren(errorEl);
        } else if (data.chatId === activeChatId) {
            sendError.textContent = data.error;
        }
        return;
    }

    const loadedMessages = data.messages || [];
    const loadedHasMore = Boolean(data.hasMore);
    chatMessagesCache.set(data.chatId, {
        messages: [...loadedMessages],
        hasMore: loadedHasMore
    });

    if (data.chatId === activeChatId) {
        currentChatMessages = loadedMessages;
        hasOlderMessages = loadedHasMore;
        renderMessages(loadedMessages);
    }
});

socket.on('older_messages', (data) => {
    if (data.chatId !== activeChatId) return;
    olderMessagesLoading = false;
    if (data.error) {
        updateOlderMessagesButton();
        const button = messagesContainer.querySelector('.load-older-messages');
        if (button) button.textContent = 'Reintentar mensajes anteriores';
        return;
    }

    const oldHeight = messagesContainer.scrollHeight;
    const oldScrollTop = messagesContainer.scrollTop;
    const knownIds = new Set(currentChatMessages.map(message => message.id));
    const olderMessages = (data.messages || []).filter(message => !knownIds.has(message.id));
    currentChatMessages = [...olderMessages, ...currentChatMessages];
    hasOlderMessages = Boolean(data.hasMore);
    chatMessagesCache.set(activeChatId, {
        messages: [...currentChatMessages],
        hasMore: hasOlderMessages
    });
    olderMessages.slice().reverse().forEach(message => appendMessageBubble(message, false, true));
    updateOlderMessagesButton();
    messagesContainer.scrollTop = oldScrollTop + messagesContainer.scrollHeight - oldHeight;
});

// Nuevo mensaje entrante o saliente en tiempo real
socket.on('new_message', (msg) => {
    console.log('Nuevo mensaje recibido:', msg);

    const targetChatId = msg.chatId || (msg.fromMe ? msg.to : msg.from);
    if (targetChatId && chatMessagesCache.has(targetChatId)) {
        const cached = chatMessagesCache.get(targetChatId);
        if (!cached.messages.some(message => message.id === msg.id)) {
            cached.messages.push(msg);
        }
    }

    if (targetChatId && chats.length > 0) {
        const chatIndex = chats.findIndex(c => c.id === targetChatId);
        if (chatIndex !== -1) {
            chats[chatIndex] = {
                ...chats[chatIndex],
                lastMessage: msg.body || (msg.hasMedia ? '[Multimedia]' : ''),
                timestamp: msg.timestamp || Date.now()
            };
            chats.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
            renderChats();
            updateNavBadges();
        }
    }

    // Si el mensaje pertenece a la conversación abierta actualmente
    if (activeChatId && (msg.chatId === activeChatId || msg.from === activeChatId || msg.to === activeChatId)) {
        if (!currentChatMessages.some(message => message.id === msg.id)) {
            currentChatMessages.push(msg);
            chatMessagesCache.set(activeChatId, {
                messages: [...currentChatMessages],
                hasMore: hasOlderMessages
            });
            appendMessageBubble(msg, true);
        }
    }
});

messagesContainer.addEventListener('click', (event) => {
    const button = event.target.closest('.media-load-button');
    if (!button) return;

    button.disabled = true;
    button.textContent = 'Cargando archivo...';
    socket.emit('get_media', { chatId: button.dataset.chatId, messageId: button.dataset.messageId }, (result) => {
        if (!result?.ok) {
            button.disabled = false;
            button.textContent = result?.error || 'No se pudo cargar el archivo';
            return;
        }

        const { mimetype, data, filename } = result.media;
        const url = `data:${mimetype};base64,${data}`;
        let mediaElement;
        if (mimetype.startsWith('image/') && mimetype !== 'image/svg+xml') {
            mediaElement = document.createElement('img');
            mediaElement.alt = filename || 'Imagen recibida';
        } else if (mimetype.startsWith('video/')) {
            mediaElement = document.createElement('video');
            mediaElement.controls = true;
        } else if (mimetype.startsWith('audio/')) {
            mediaElement = document.createElement('audio');
            mediaElement.controls = true;
        } else {
            mediaElement = document.createElement('a');
            mediaElement.download = filename || 'archivo';
            mediaElement.textContent = `Descargar ${filename || 'archivo'}`;
        }
        mediaElement.classList.add('media-preview');
        if (mediaElement.tagName === 'A') mediaElement.href = url;
        else mediaElement.src = url;
        button.replaceWith(mediaElement);
    });
});

mediaInput.addEventListener('change', () => {
    attachmentName.textContent = mediaInput.files[0]?.name || '';
    sendError.textContent = '';
});

btnAttach.addEventListener('click', () => mediaInput.click());

messageForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const body = messageInput.value.trim();
    const file = mediaInput.files[0];
    const chatId = activeChatId;
    if ((!body && !file) || !chatId) return;

    sendError.textContent = '';
    const send = (media) => socket.emit('send_message', { chatId, body, media }, (result) => {
        if (result?.ok) {
            if (activeChatId === chatId && messageInput.value.trim() === body && mediaInput.files[0] === file) {
                messageInput.value = '';
                mediaInput.value = '';
                attachmentName.textContent = '';
            }
        } else if (activeChatId === chatId) sendError.textContent = result?.error || 'No se pudo enviar el mensaje';
    });

    if (!file) return send();
    if (file.size > 8 * 1024 * 1024) {
        if (activeChatId === chatId) sendError.textContent = 'El archivo supera el límite de 8 MB';
        return;
    }
    const reader = new FileReader();
    reader.onload = () => send({
        mimetype: file.type || 'application/octet-stream',
        filename: file.name,
        data: reader.result.split(',')[1]
    });
    reader.onerror = () => { if (activeChatId === chatId) sendError.textContent = 'No se pudo leer el archivo'; };
    reader.readAsDataURL(file);
});

/* =====================================
   INTERACCIONES DE USUARIO Y NAVEGACIÓN
   ===================================== */

// Navegación lateral permanente
navButtons.forEach(btn => {
    btn.addEventListener('click', () => {
        setActiveView(btn.dataset.view);
    });
});

// Botón de Conectar (sidebar, dashboard hero y configuración)
function triggerStartConnection() {
    showQRModal(null, 'Iniciando navegador y generando código QR...');
    socket.emit('start_connection');
}

function triggerDisconnectSession() {
    if (confirm('¿Deseas cerrar la sesión de WhatsApp actual?')) {
        socket.emit('disconnect_session');
        clearSessionUIState();
    }
}

btnConnect.addEventListener('click', triggerStartConnection);
btnDashboardConnect?.addEventListener('click', triggerStartConnection);
btnSettingsConnect?.addEventListener('click', triggerStartConnection);

btnDisconnect.addEventListener('click', triggerDisconnectSession);
btnSettingsDisconnect?.addEventListener('click', triggerDisconnectSession);

// Botón para cerrar modal de QR manualmente
btnCloseQr.addEventListener('click', () => {
    hideQRModal();
});

// Filtrado en vivo de chats (WhatsApp)
searchInput.addEventListener('input', () => {
    renderChats();
});

chatListContainer.addEventListener('click', (event) => {
    const item = event.target.closest('.chat-item');
    if (!item) return;
    const chat = chats.find(candidate => candidate.id === item.dataset.chatId);
    if (chat) selectChat(chat);
});

// Controles del Dashboard Operativo
dashboardSearchInput?.addEventListener('input', () => {
    renderDashboard();
});

dashboardFilters?.addEventListener('click', (event) => {
    const pill = event.target.closest('.filter-pill');
    if (!pill) return;
    dashboardFilter = pill.dataset.filter || 'all';
    dashboardFilters.querySelectorAll('.filter-pill').forEach(el => {
        el.classList.toggle('active', el === pill);
    });
    renderDashboard();
});

btnAnalyzeAllDashboard?.addEventListener('click', () => {
    const monitoredIds = dashboardGroups
        .filter(g => !excludedGroupIds.has(g.id))
        .map(g => g.id);
    if (monitoredIds.length > 0) {
        analyzeDashboardBatch(monitoredIds, true);
    }
});

dashboardGroupsGrid?.addEventListener('click', (event) => {
    const actionBtn = event.target.closest('[data-action]');
    if (!actionBtn) return;
    const card = actionBtn.closest('.group-card');
    const groupId = card?.dataset.groupId;
    if (!groupId) return;

    const action = actionBtn.dataset.action;
    if (action === 'open-chat') {
        openGroupConversation(groupId);
    } else if (action === 'analyze-group') {
        analyzeSingleGroup(groupId, true);
    } else if (action === 'view-detail') {
        const group = dashboardGroups.find(g => g.id === groupId);
        if (group) openGroupSummaryModal(group);
    }
});

// Controles de la vista Grupos
groupsSearchInput?.addEventListener('input', () => {
    renderGroupsDirectory();
});

btnGroupsSelectAll?.addEventListener('click', () => {
    excludedGroupIds.clear();
    saveExcludedGroups(excludedGroupIds);
    renderGroupsDirectory();
    renderDashboard();
    updateNavBadges();
});

groupsDirectoryList?.addEventListener('change', (event) => {
    const checkbox = event.target.closest('[data-action="toggle-monitor"]');
    if (!checkbox) return;
    const row = checkbox.closest('.group-dir-row');
    const groupId = row?.dataset.groupId;
    if (!groupId) return;

    if (checkbox.checked) {
        excludedGroupIds.delete(groupId);
    } else {
        excludedGroupIds.add(groupId);
    }
    saveExcludedGroups(excludedGroupIds);
    renderDashboard();
    updateNavBadges();
});

groupsDirectoryList?.addEventListener('click', (event) => {
    const actionBtn = event.target.closest('button[data-action]');
    if (!actionBtn) return;
    const row = actionBtn.closest('.group-dir-row');
    const groupId = row?.dataset.groupId;
    if (!groupId) return;

    const action = actionBtn.dataset.action;
    if (action === 'open-chat') {
        openGroupConversation(groupId);
    } else if (action === 'analyze-group') {
        analyzeSingleGroup(groupId, true);
    }
});

// Controles de Configuración
settingAutoAnalyze?.addEventListener('change', () => {
    userPrefs.autoAnalyze = settingAutoAnalyze.checked;
    savePreferences(userPrefs);
});

settingMessageLimit?.addEventListener('change', () => {
    userPrefs.messageLimit = Number(settingMessageLimit.value) || 50;
    savePreferences(userPrefs);
});

settingAutoLimit?.addEventListener('change', () => {
    userPrefs.autoLimit = settingAutoLimit.value || '10';
    savePreferences(userPrefs);
});

/* =====================================
   INTERACCIONES: RESUMEN CON IA
   ===================================== */

// Botón para generar resumen de la conversación activa
if (btnGenerateSummary) {
    btnGenerateSummary.addEventListener('click', () => {
        if (!activeChatId || summaryInFlight) return;
        summaryInFlight = true;
        btnGenerateSummary.disabled = true;
        summaryLoading.querySelector('p').textContent = 'Generando resumen...';

        // Mostrar modal en estado de carga
        summaryModal.classList.remove('hidden');
        summaryLoading.classList.remove('hidden');
        summaryContent.classList.add('hidden');
        summaryError.classList.add('hidden');

        // Normalizar los mensajes en el formato requerido: [{ sender, content }]
        const messagesForSummary = currentChatMessages.map(msg => {
            let sender = 'Participante';
            if (msg.fromMe) {
                sender = 'Tú';
            } else if (msg.author && !msg.author.includes('@lid')) {
                sender = msg.author;
            } else if (chatHeaderName.textContent && !chatHeaderName.textContent.includes('@lid')) {
                sender = chatHeaderName.textContent;
            }
            return {
                sender,
                content: msg.body || ''
            };
        }).filter(m => m.content.trim().length > 0);

        // Solicitar resumen al servicio a través de Socket.io
        socket.emit('generate_summary', { 
            chatId: activeChatId, 
            messages: messagesForSummary 
        }, (res) => {
            summaryInFlight = false;
            btnGenerateSummary.disabled = false;

            if (res && res.ok && res.summary) {
                renderSummaryModalContent(res.summary, res.provider);
            } else {
                summaryLoading.classList.add('hidden');
                summaryError.classList.remove('hidden');
                summaryError.textContent = res?.error || 'No se pudo generar el resumen en este momento.';
            }
        });
    });
}

// Botón para cerrar modal de resumen
if (btnCloseSummary) {
    btnCloseSummary.addEventListener('click', () => {
        summaryModal.classList.add('hidden');
    });
}

// Botón para copiar el resumen generado al portapapeles
if (btnCopySummary) {
    btnCopySummary.addEventListener('click', async () => {
        const fullSummaryToCopy = [
            `📌 Tema principal: ${summaryTopic.textContent}`,
            `👥 Participantes: ${summaryParticipants.textContent}`,
            `📋 Pendientes: ${summaryPending.textContent}`,
            `📅 Fecha detectada: ${summaryDate.textContent}`,
            `\n⛔ Stoppers:\n${Array.from(summaryRawText.children, (item, index) => `${index + 1}. ${item.textContent}`).join('\n')}`
        ].join('\n');

        if (!fullSummaryToCopy.trim()) return;

        try {
            await navigator.clipboard.writeText(fullSummaryToCopy);
            const originalText = btnCopySummary.textContent;
            btnCopySummary.textContent = '✅ ¡Copiado!';
            setTimeout(() => {
                btnCopySummary.textContent = originalText;
            }, 2000);
        } catch (err) {
            console.error('Error al copiar:', err);
        }
    });
}

// Inicializar vista predeterminada y preferencias visuales
setActiveView('dashboard');
syncSettingsUI({ status: currentStatus });
renderDashboard();
renderGroupsDirectory();
