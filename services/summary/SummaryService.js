const MockSummaryProvider = require('./MockSummaryProvider');

const MAX_MESSAGES = 50;
const MAX_SENDER_CHARS = 120;
const MAX_MESSAGE_CHARS = 5000;
const MAX_TOTAL_CHARS = 20000;

/**
 * Capa de abstracción para la generación de resúmenes de conversaciones.
 * 
 * Permite cambiar de proveedor (Mock, Gemini, OpenAI, Claude, etc.)
 * sin alterar la lógica de la aplicación ni la interfaz de usuario.
 */
class SummaryService {
    /**
     * @param {import('./SummaryProvider')} [provider] - Proveedor inicial (por defecto MockSummaryProvider)
     */
    constructor(provider = new MockSummaryProvider()) {
        this.setProvider(provider);
    }

    /**
     * Permite intercambiar el proveedor de resúmenes dinámicamente en tiempo de ejecución.
     * @param {import('./SummaryProvider')} provider
     */
    setProvider(provider) {
        if (!provider || typeof provider.generateSummary !== 'function') {
            throw new Error("El proveedor debe implementar el método generateSummary(messages)");
        }
        this.provider = provider;
    }

    /**
     * Retorna el nombre del proveedor actualmente activo
     * @returns {string}
     */
    getProviderName() {
        return this.provider.constructor.name;
    }

    /**
     * Genera un resumen a partir de un arreglo de mensajes.
     * 
     * @param {Array<{sender: string, content: string}>} messages - Lista de mensajes
     * @returns {Promise<{topic: string, participants: string[], pendingTasks: string, detectedDates: string, stoppers: string[], rawSummary: string}>}
     */
    async generateSummary(messages) {
        if (!Array.isArray(messages)) {
            throw new Error("El método generateSummary requiere un arreglo de mensajes");
        }
        if (messages.length > MAX_MESSAGES) {
            throw new Error(`El resumen admite hasta ${MAX_MESSAGES} mensajes`);
        }

        // Sanitizar y validar estructura de los mensajes
        const normalizedMessages = messages
            .filter(m => m && typeof m === 'object')
            .map(m => ({
                sender: String(m.sender || 'Desconocido').trim(),
                content: String(m.content || '').trim()
            }))
            .filter(m => m.content.length > 0);

        if (normalizedMessages.some(m => m.sender.length > MAX_SENDER_CHARS)) {
            throw new Error(`Cada remitente puede tener hasta ${MAX_SENDER_CHARS} caracteres`);
        }
        const oversizedMessage = normalizedMessages.find(m => m.content.length > MAX_MESSAGE_CHARS);
        if (oversizedMessage) {
            throw new Error(`Cada mensaje puede tener hasta ${MAX_MESSAGE_CHARS} caracteres`);
        }
        const totalChars = normalizedMessages.reduce((total, message) => total + message.sender.length + message.content.length, 0);
        if (totalChars > MAX_TOTAL_CHARS) {
            throw new Error(`El contenido total puede tener hasta ${MAX_TOTAL_CHARS} caracteres`);
        }

        const result = normalizedMessages.length
            ? await this.provider.generateSummary(normalizedMessages)
            : {
                topic: 'Sin mensajes suficientes',
                participants: [],
                pendingTasks: 'No se identificaron tareas pendientes.',
                detectedDates: 'No especificada',
                stoppers: []
            };
        const topic = typeof result?.topic === 'string' ? result.topic : 'Conversación general';
        const participants = Array.isArray(result?.participants)
            ? result.participants.filter(item => typeof item === 'string')
            : [];
        const pendingTasks = typeof result?.pendingTasks === 'string' ? result.pendingTasks : 'Ninguno especificado';
        const detectedDates = typeof result?.detectedDates === 'string' ? result.detectedDates : 'No especificada';
        const stoppers = Array.isArray(result?.stoppers)
            ? result.stoppers.filter(item => typeof item === 'string' && item.trim())
            : [];

        return {
            topic,
            participants,
            pendingTasks,
            detectedDates,
            stoppers,
            rawSummary: [
                `Tema principal: ${topic}`,
                `Participantes: ${participants.join(', ') || 'Ninguno'}`,
                `Pendientes: ${pendingTasks}`,
                `Fecha detectada: ${detectedDates}`,
                `Stoppers: ${stoppers.length ? stoppers.join('; ') : 'Ninguno'}`
            ].join('\n')
        };
    }
}

module.exports = SummaryService;
