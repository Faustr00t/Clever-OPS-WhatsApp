const SummaryProvider = require('./SummaryProvider');
const {
    analyzeTechnicalConversation,
    stripConversationalWrappers,
    classifyTechnicalContent
} = require('./technicalAnalysis');

const ACTIVITY_LABELS = {
    Release: 'una actividad de liberación',
    Hotfix: 'un hotfix',
    Deploy: 'una actividad de despliegue',
    Incidente: 'un incidente técnico',
    Bug: 'una corrección de falla',
    Testing: 'una actividad de pruebas',
    Validación: 'una actividad de validación',
    Feature: 'el desarrollo de una funcionalidad',
    Mejora: 'una mejora técnica',
    Soporte: 'una atención de soporte'
};

const ACTION_PATTERN = /\b(pausar|publicar|desplegar|deploy|liberar|implementar|desarrollar|corregir|arreglar|actualizar|subir|hacer merge|merge|validar|probar|testing|certificar|aprobar|refactorizar|optimizar|atender|revisar|crear|habilitar|deshabilitar|reiniciar|revertir|rollback)\b/i;
const PENDING_PATTERN = /\b(pendiente|falta(?:\s+por)?|por favor|favor de|se solicita|solicita|avisar|por confirmar|falta confirmar|confirmar asistencia|iniciar|requiere|quedar[aá]? pendiente|para validar|para aprobar|dar seguimiento)\b/i;
const BLOCKER_PATTERN = /\b(stopper|blocker|bloquea|bloqueado|impide|no permite|no se puede|crash|ca[ií]d[ao]|rollback|error\s+(?:cr[ií]tico|500|404|en producci[oó]n)|falla\s+(?:cr[ií]tica|en producci[oó]n))\b/i;

/**
 * Extrae líneas limpias y útiles de los mensajes filtrados,
 * descartando encabezados puros de fecha/versión o líneas que solo nombran una rama.
 * @param {Array<{sender: string, content: string}>} messages
 * @param {string[]} branches
 * @param {string[]} versions
 * @returns {string[]}
 */
function extractInformativeLines(messages, branches, versions) {
    const lines = [];
    const seen = new Set();

    for (const msg of messages) {
        const rawLines = msg.content.split(/\r?\n+/);
        for (const rawLine of rawLines) {
            const cleaned = stripConversationalWrappers(rawLine).replace(/^#+\s*/, '').trim();
            if (!cleaned) continue;

            // Omitir líneas que solo contienen la rama o solo el tag [release/...] + fecha
            if (branches.some(b => b.toLowerCase() === cleaned.toLowerCase())) continue;
            if (/^\[[^\]]+\]\s*[-–—]?\s*.*$/.test(cleaned) && versions.some(v => cleaned.toLowerCase().includes(v))) continue;

            const key = cleaned.toLowerCase();
            if (!seen.has(key)) {
                seen.add(key);
                lines.push(cleaned);
            }
        }
    }

    return lines;
}

/**
 * Determina el texto de actividad principal según los tipos internos detectados.
 * @param {string[]} messageTypes
 * @returns {string}
 */
function resolvePrimaryActivity(messageTypes) {
    const priority = ['Release', 'Hotfix', 'Deploy', 'Incidente', 'Bug', 'Testing', 'Validación', 'Feature', 'Mejora', 'Soporte'];
    for (const type of priority) {
        if (messageTypes.includes(type)) {
            return ACTIVITY_LABELS[type];
        }
    }
    return 'una actividad técnica';
}

/**
 * Selecciona las ramas más representativas para describir dónde se trabajó.
 * @param {string[]} branches
 * @param {string[]} versions
 * @returns {string[]}
 */
function selectWorkingBranches(branches, versions) {
    const working = branches.filter(branch => {
        const lower = branch.toLowerCase();
        const isPureReleaseVersionTag = /^release\/v?\d/.test(lower) && versions.some(v => lower.endsWith(v));
        return !(isPureReleaseVersionTag && branches.length > 1);
    });
    return working.length > 0 ? working : branches;
}

/**
 * Construye el resumen en lenguaje natural para conversaciones técnicas.
 * @param {ReturnType<typeof analyzeTechnicalConversation>} analysis
 */
function buildTechnicalSummary(analysis) {
    const {
        cleanedMessages,
        activeParticipants,
        messageTypes,
        versions,
        branches,
        projects,
        dates
    } = analysis;

    const lines = extractInformativeLines(cleanedMessages, branches, versions);
    const activity = resolvePrimaryActivity(messageTypes);
    const sentences = [];

    let intro = `Se identificó ${activity}`;
    if (versions.length > 0) {
        intro += ` correspondiente a la versión ${versions.join(', ')}`;
    }
    if (projects.length > 0) {
        intro += ` del proyecto ${projects.join(', ')}`;
    }
    sentences.push(`${intro}.`);

    const issueLines = lines.filter(line => {
        const { messageTypes: lineTypes } = classifyTechnicalContent(line);
        return lineTypes.some(t => ['Bug', 'Incidente', 'Soporte'].includes(t)) && !ACTION_PATTERN.test(line);
    });

    if (issueLines.length > 0) {
        const detail = issueLines[0];
        if (/^(?:[A-Z0-9_-]+\s+){1,4}(?:FIX|SOPORTE|BUG|ERROR)$/i.test(detail)) {
            const hasSupport = /\bsoporte\b/i.test(detail);
            sentences.push(
                hasSupport
                    ? 'Se reportó una corrección relacionada con soporte.'
                    : 'Se reportó una corrección técnica prioritaria.'
            );
        } else {
            sentences.push(`Se reportó: ${detail.replace(/\.+$/, '')}.`);
        }
    } else if (messageTypes.includes('Bug') || messageTypes.includes('Incidente') || messageTypes.includes('Soporte')) {
        const contextParts = [];
        if (messageTypes.includes('Bug') || messageTypes.includes('Incidente')) contextParts.push('una corrección de falla o incidente');
        if (messageTypes.includes('Soporte')) contextParts.push('atención de soporte');
        sentences.push(`Se abordó ${contextParts.join(' relacionada con ')}.`);
    }

    const workingBranches = selectWorkingBranches(branches, versions);
    if (workingBranches.length > 0) {
        const label = workingBranches.length === 1 ? 'la rama' : 'las ramas';
        sentences.push(`Se trabajó sobre ${label} ${workingBranches.join(', ')}.`);
    }

    const actionLines = lines.filter(line =>
        (ACTION_PATTERN.test(line) || /\b(creando\s+(?:hotfix|fix|rama|branch))\b/i.test(line)) &&
        !BLOCKER_PATTERN.test(line)
    );
    if (actionLines.length > 0) {
        const formattedActions = actionLines
            .slice(0, 3)
            .map(l => l.replace(/\.+$/, ''))
            .join('; ');
        sentences.push(`Las acciones principales incluyeron: ${formattedActions}.`);
    }

    const stoppers = lines
        .filter(line => BLOCKER_PATTERN.test(line))
        .slice(0, 5);

    const pendingLines = lines.filter(line => PENDING_PATTERN.test(line));
    let pendingTasks = 'No se identificaron tareas pendientes.';
    if (pendingLines.length > 0) {
        pendingTasks = pendingLines.slice(0, 3).map(l => l.replace(/\.+$/, '')).join('; ') + '.';
    } else if (actionLines.length > 0) {
        pendingTasks = actionLines.slice(0, 2).map(l => l.replace(/\.+$/, '')).join('; ') + '.';
    } else if (messageTypes.includes('Testing') || messageTypes.includes('Validación')) {
        pendingTasks = 'Completar las pruebas y validación técnica correspondiente.';
    }

    return {
        topic: sentences.join(' '),
        participants: activeParticipants,
        pendingTasks,
        detectedDates: dates.length > 0 ? dates.join(', ') : 'No especificada',
        stoppers
    };
}

/**
 * Proveedor simulado para pruebas y desarrollo.
 * No realiza llamadas a APIs externas y retorna un resumen en lenguaje natural
 * optimizado para conversaciones técnicas y generales.
 */
class MockSummaryProvider extends SummaryProvider {
    /**
     * @param {Array<{sender: string, content: string}>} messages
     */
    async generateSummary(messages) {
        if (!Array.isArray(messages) || messages.length === 0) {
            return {
                topic: "Sin mensajes suficientes",
                participants: [],
                pendingTasks: "No se identificaron tareas pendientes.",
                detectedDates: "No especificada",
                stoppers: []
            };
        }

        const analysis = analyzeTechnicalConversation(messages);

        if (analysis.isTechnical) {
            return buildTechnicalSummary(analysis);
        }

        // Flujo general para conversaciones no técnicas (conserva compatibilidad previa)
        const allContent = analysis.cleanedMessages.map(m => m.content || '').join(' ').toLowerCase();

        let topic = 'Solicitud de reporte';
        let pending = 'Entrega de reporte';
        let date = analysis.dates[0] || 'mañana';

        if (allContent.includes('reunión') || allContent.includes('junta') || allContent.includes('llamada')) {
            topic = 'Coordinación de reunión';
            pending = 'Confirmar asistencia a la llamada/reunión';
            date = analysis.dates[0] || (allContent.includes('hoy') ? 'hoy' : (allContent.includes('lunes') ? 'lunes' : 'próxima semana'));
        } else if (allContent.includes('pago') || allContent.includes('factura') || allContent.includes('transferencia')) {
            topic = 'Gestión de pagos y facturas';
            pending = 'Enviar comprobante de transferencia';
            date = 'fin de mes';
        } else if (!allContent.includes('reporte')) {
            topic = 'Conversación general del equipo';
            pending = 'Dar seguimiento a los acuerdos conversados';
            date = analysis.dates[0] || 'No especificada';
        }

        return {
            topic,
            participants: analysis.activeParticipants,
            pendingTasks: pending,
            detectedDates: date,
            stoppers: []
        };
    }
}

module.exports = MockSummaryProvider;
