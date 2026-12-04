const DEFAULT_MESSAGE_LIMIT = 50;
const MAX_MESSAGE_LIMIT = 50;
const MAX_SENDER_CHARS = 120;
const MAX_MESSAGE_CHARS = 5000;
const MAX_TOTAL_CHARS = 20000;

/**
 * Normaliza un número de mensajes válido dentro del rango permitido por SummaryService.
 * @param {number} limit
 * @returns {number}
 */
function normalizeMessageLimit(limit) {
    const parsed = Number(limit);
    if (!Number.isFinite(parsed) || parsed < 1) return DEFAULT_MESSAGE_LIMIT;
    return Math.min(Math.floor(parsed), MAX_MESSAGE_LIMIT);
}

/**
 * Convierte mensajes crudos de whatsapp-web.js al formato esperado por SummaryService,
 * recortando mensajes antiguos o textos individuales muy extensos para respetar los límites del servicio.
 * @param {Array<object>} rawMessages
 * @param {string} groupDisplayName
 * @returns {Array<{sender: string, content: string}>}
 */
function prepareMessagesForSummary(rawMessages, groupDisplayName = 'Grupo') {
    if (!Array.isArray(rawMessages) || rawMessages.length === 0) return [];

    const normalized = [];
    for (const msg of rawMessages) {
        if (!msg) continue;

        let senderName = groupDisplayName;
        if (msg.fromMe) {
            senderName = 'Tú';
        } else if (msg._data?.notifyName) {
            senderName = msg._data.notifyName;
        } else if (typeof msg.author === 'string' && !msg.author.includes('@lid')) {
            senderName = msg.author.split('@')[0];
        }

        const safeSender = String(senderName || 'Participante').trim().slice(0, MAX_SENDER_CHARS) || 'Participante';
        const rawBody = msg.body || (msg.hasMedia ? '[Multimedia]' : '');
        const safeContent = String(rawBody).trim().slice(0, MAX_MESSAGE_CHARS);

        if (safeContent.length > 0) {
            normalized.push({ sender: safeSender, content: safeContent });
        }
    }

    // Conservar los mensajes más recientes dentro del presupuesto total de caracteres
    const selected = [];
    let totalChars = 0;
    for (let i = normalized.length - 1; i >= 0 && selected.length < MAX_MESSAGE_LIMIT; i--) {
        const entry = normalized[i];
        const entryChars = entry.sender.length + entry.content.length;
        if (totalChars + entryChars > MAX_TOTAL_CHARS) {
            if (selected.length === 0) {
                const available = Math.max(1, MAX_TOTAL_CHARS - entry.sender.length);
                selected.unshift({
                    sender: entry.sender,
                    content: entry.content.slice(0, available)
                });
            }
            break;
        }
        selected.unshift(entry);
        totalChars += entryChars;
    }

    return selected;
}

/**
 * Servicio en memoria para monitorear grupos de WhatsApp, contar mensajes recientes
 * y gestionar el ciclo de vida y caché de sus resúmenes generados por IA.
 */
class GroupMonitorService {
    /**
     * @param {import('../summary/SummaryService')} summaryService
     */
    constructor(summaryService) {
        this.summaryService = summaryService;
        this.groups = new Map();
        this.inFlightAnalyses = new Map();
    }

    /**
     * Sincroniza la lista de grupos detectados desde formatChats().
     * Mantiene resúmenes existentes y marca como desactualizados si hubo nueva actividad.
     * @param {Array<object>} formattedChats
     * @returns {Array<object>}
     */
    syncGroups(formattedChats) {
        if (!Array.isArray(formattedChats)) return this.getAll();

        const groupChats = formattedChats.filter(chat => chat && chat.isGroup);
        const activeIds = new Set(groupChats.map(chat => chat.id));

        for (const existingId of this.groups.keys()) {
            if (!activeIds.has(existingId)) {
                this.groups.delete(existingId);
            }
        }

        for (const chat of groupChats) {
            const existing = this.groups.get(chat.id);
            const nextTimestamp = chat.timestamp || Date.now();

            if (!existing) {
                this.groups.set(chat.id, {
                    id: chat.id,
                    name: chat.name || 'Grupo de WhatsApp',
                    lastActivity: nextTimestamp,
                    unreadCount: chat.unreadCount || 0,
                    lastMessage: chat.lastMessage || '',
                    recentMessagesCount: null,
                    hasMoreRecentMessages: false,
                    analysisStatus: 'pending',
                    summary: null,
                    provider: null,
                    analyzedAt: null,
                    lastAnalyzedTimestamp: null,
                    error: null
                });
                continue;
            }

            existing.name = chat.name || existing.name;
            existing.unreadCount = chat.unreadCount || 0;
            existing.lastMessage = chat.lastMessage || existing.lastMessage;

            if (nextTimestamp > existing.lastActivity) {
                existing.lastActivity = nextTimestamp;
                if (existing.analysisStatus === 'completed' || existing.analysisStatus === 'empty') {
                    existing.analysisStatus = 'outdated';
                }
            }
        }

        return this.getAll();
    }

    /**
     * Actualiza las métricas del grupo cuando llega un nuevo mensaje en tiempo real.
     * @param {object} formattedMsg
     * @returns {object|null}
     */
    onNewMessage(formattedMsg) {
        if (!formattedMsg || !formattedMsg.chatId) return null;
        const group = this.groups.get(formattedMsg.chatId);
        if (!group) return null;

        const msgTime = formattedMsg.timestamp || Date.now();
        if (msgTime >= group.lastActivity) {
            group.lastActivity = msgTime;
            if (formattedMsg.body) {
                group.lastMessage = formattedMsg.body;
            }
        }

        if (typeof group.recentMessagesCount === 'number') {
            if (group.recentMessagesCount < MAX_MESSAGE_LIMIT) {
                group.recentMessagesCount += 1;
            } else {
                group.hasMoreRecentMessages = true;
            }
        }

        if (group.analysisStatus === 'completed' || group.analysisStatus === 'empty') {
            group.analysisStatus = 'outdated';
        }

        return this.serializeGroup(group);
    }

    /**
     * Devuelve un snapshot serializable de un grupo.
     * @param {object} group
     */
    serializeGroup(group) {
        return {
            id: group.id,
            name: group.name,
            lastActivity: group.lastActivity,
            unreadCount: group.unreadCount,
            lastMessage: group.lastMessage,
            recentMessagesCount: group.recentMessagesCount,
            hasMoreRecentMessages: group.hasMoreRecentMessages,
            analysisStatus: group.analysisStatus,
            summary: group.summary,
            provider: group.provider,
            analyzedAt: group.analyzedAt,
            error: group.error
        };
    }

    /**
     * Lista todos los grupos ordenados por última actividad descendente.
     * @returns {Array<object>}
     */
    getAll() {
        return Array.from(this.groups.values())
            .sort((a, b) => (b.lastActivity || 0) - (a.lastActivity || 0))
            .map(group => this.serializeGroup(group));
    }

    /**
     * Obtiene un grupo por ID.
     * @param {string} groupId
     */
    getById(groupId) {
        const group = this.groups.get(groupId);
        return group ? this.serializeGroup(group) : null;
    }

    /**
     * Analiza un grupo concreto obteniendo sus mensajes recientes y ejecutando SummaryService.
     * Deduplica ejecuciones concurrentes sobre el mismo grupo.
     */
    async analyzeGroup(whatsappClient, groupId, options = {}) {
        const {
            force = false,
            messageLimit = DEFAULT_MESSAGE_LIMIT,
            onUpdate = () => {},
            isClientActive = () => true
        } = options;

        if (!whatsappClient || !isClientActive()) {
            throw new Error('WhatsApp no está conectado');
        }

        const existingGroup = this.groups.get(groupId);
        if (!force && existingGroup && existingGroup.analysisStatus === 'completed' && existingGroup.summary) {
            return this.serializeGroup(existingGroup);
        }

        if (this.inFlightAnalyses.has(groupId)) {
            return this.inFlightAnalyses.get(groupId);
        }

        const task = (async () => {
            const limit = normalizeMessageLimit(messageLimit);
            let group = this.groups.get(groupId);

            if (!group) {
                group = {
                    id: groupId,
                    name: 'Grupo de WhatsApp',
                    lastActivity: Date.now(),
                    unreadCount: 0,
                    lastMessage: '',
                    recentMessagesCount: null,
                    hasMoreRecentMessages: false,
                    analysisStatus: 'analyzing',
                    summary: null,
                    provider: null,
                    analyzedAt: null,
                    lastAnalyzedTimestamp: null,
                    error: null
                };
                this.groups.set(groupId, group);
            } else {
                group.analysisStatus = 'analyzing';
                group.error = null;
            }

            onUpdate(this.serializeGroup(group));

            try {
                const chat = await whatsappClient.getChatById(groupId);
                if (!isClientActive()) {
                    throw new Error('WhatsApp se desconectó durante el análisis');
                }
                if (!chat || !chat.isGroup) {
                    throw new Error('La conversación seleccionada no es un grupo');
                }

                if (chat.name || chat.formattedTitle) {
                    group.name = chat.name || chat.formattedTitle;
                }

                const fetchedMessages = await chat.fetchMessages({ limit: limit + 1 });
                if (!isClientActive()) {
                    throw new Error('WhatsApp se desconectó durante la lectura de mensajes');
                }

                const recentSlice = fetchedMessages.slice(-limit);
                group.recentMessagesCount = recentSlice.length;
                group.hasMoreRecentMessages = fetchedMessages.length > limit;

                const lastFetched = recentSlice[recentSlice.length - 1];
                if (lastFetched?.timestamp) {
                    const lastMs = lastFetched.timestamp * 1000;
                    if (lastMs > group.lastActivity) group.lastActivity = lastMs;
                    if (lastFetched.body) group.lastMessage = lastFetched.body;
                }

                const prepared = prepareMessagesForSummary(recentSlice, group.name);
                if (prepared.length === 0) {
                    group.analysisStatus = 'empty';
                    group.summary = null;
                    group.provider = this.summaryService.getProviderName();
                    group.analyzedAt = Date.now();
                    group.lastAnalyzedTimestamp = group.lastActivity;
                    group.error = null;

                    const serialized = this.serializeGroup(group);
                    onUpdate(serialized);
                    return serialized;
                }

                const summary = await this.summaryService.generateSummary(prepared);
                group.summary = summary;
                group.provider = this.summaryService.getProviderName();
                group.analysisStatus = 'completed';
                group.analyzedAt = Date.now();
                group.lastAnalyzedTimestamp = group.lastActivity;
                group.error = null;

                const serialized = this.serializeGroup(group);
                onUpdate(serialized);
                return serialized;
            } catch (err) {
                group.analysisStatus = 'error';
                group.error = err.message || 'No se pudo analizar el grupo';
                const serialized = this.serializeGroup(group);
                onUpdate(serialized);
                throw err;
            } finally {
                this.inFlightAnalyses.delete(groupId);
            }
        })();

        this.inFlightAnalyses.set(groupId, task);
        return task;
    }

    /**
     * Analiza secuencialmente un lote de grupos para no saturar Puppeteer ni la cuota de la IA.
     */
    async analyzeGroupsBatch(whatsappClient, groupIds, options = {}) {
        const {
            force = false,
            messageLimit = DEFAULT_MESSAGE_LIMIT,
            delayMs = 150,
            onUpdate = () => {},
            isClientActive = () => true
        } = options;

        const results = [];
        const uniqueIds = [...new Set((Array.isArray(groupIds) ? groupIds : []).filter(id => typeof id === 'string'))];

        for (let i = 0; i < uniqueIds.length; i++) {
            if (!isClientActive()) break;
            const groupId = uniqueIds[i];

            try {
                const updated = await this.analyzeGroup(whatsappClient, groupId, {
                    force,
                    messageLimit,
                    onUpdate,
                    isClientActive
                });
                results.push({ ok: true, group: updated });
            } catch (err) {
                results.push({ ok: false, groupId, error: err.message });
            }

            if (delayMs > 0 && i < uniqueIds.length - 1 && isClientActive()) {
                await new Promise(resolve => setTimeout(resolve, delayMs));
            }
        }

        return results;
    }

    /**
     * Limpia el estado almacenado al cerrar sesión.
     */
    clear() {
        this.groups.clear();
        this.inFlightAnalyses.clear();
    }
}

module.exports = {
    GroupMonitorService,
    prepareMessagesForSummary,
    normalizeMessageLimit
};
