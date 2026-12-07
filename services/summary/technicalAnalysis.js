/**
 * Utilidades internas de análisis técnico y filtrado de ruido conversacional
 * para enriquecer la interpretación de conversaciones de desarrollo, soporte,
 * QA, liberaciones y operación sin alterar las APIs ni el formato de salida.
 */

const TECHNICAL_KEYWORD_GROUPS = {
    incidentes: [
        'bug', 'error', 'falla', 'incidente', 'crash', 'stopper', 'blocker',
        'corrección', 'correccion', 'fix', 'hotfix'
    ],
    desarrollo: [
        'feature', 'historia', 'desarrollo', 'implementación', 'implementacion',
        'mejora', 'refactor', 'optimización', 'optimizacion'
    ],
    liberaciones: [
        'release', 'deploy', 'rollback', 'liberación', 'liberacion',
        'publicación', 'publicacion', 'publicar', 'producción', 'produccion',
        'versión', 'version', 'beta'
    ],
    git: [
        'branch', 'rama', 'merge', 'commit', 'pull request',
        'develop', 'main', 'master', 'release', 'hotfix'
    ],
    qa: [
        'testing', 'pruebas', 'prueba', 'validación', 'validacion',
        'validar', 'certificación', 'certificacion', 'aprobación', 'aprobacion', 'qa'
    ],
    soporte: [
        'ticket', 'soporte', 'seguimiento', 'atención', 'atencion', 'reporte'
    ]
};

const MAX_SUMMARY_INPUT_CHARS = 8000;

const MESSAGE_TYPE_PATTERNS = [
    { type: 'Release', pattern: /\b(release|liberaci[oó]n|liberar|beta)\b/i },
    { type: 'Hotfix', pattern: /\b(hotfix)\b/i },
    { type: 'Bug', pattern: /\b(bug|fix|correcci[oó]n|corregir)\b/i },
    { type: 'Soporte', pattern: /\b(soporte|ticket|atenci[oó]n|seguimiento)\b/i },
    { type: 'Testing', pattern: /\b(testing|pruebas?|qa)\b/i },
    { type: 'Deploy', pattern: /\b(deploy|despliegue|desplegar|publicaci[oó]n|publicar|rollback|producci[oó]n)\b/i },
    { type: 'Feature', pattern: /\b(feature|historia|desarrollo|implementaci[oó]n|implementar)\b/i },
    { type: 'Mejora', pattern: /\b(mejora|refactor|optimizaci[oó]n|optimizar)\b/i },
    { type: 'Incidente', pattern: /\b(incidente|falla|crash|error|stopper|blocker|ca[ií]d[ao])\b/i },
    { type: 'Validación', pattern: /\b(validaci[oó]n|validar|certificaci[oó]n|certificar|aprobaci[oó]n|aprobar)\b/i }
];

const NOISE_PHRASES = new Set([
    'hola', 'holi', 'buenas', 'buen dia', 'buenos dias', 'buenas tardes', 'buenas noches',
    'que tal', 'como estan', 'como estas', 'saludos', 'hi', 'hello', 'hey',
    'ok', 'okay', 'okey', 'oki', 'va', 'vale', 'dale', 'listo', 'entendido', 'enterado',
    'enterada', 'de acuerdo', 'perfecto', 'recibido', 'copiado', 'copy', 'ack', 'confirmado',
    'si', 'sip', 'sep', 'claro', 'exacto', 'por supuesto', 'hecho', 'ya quedo', 'genial',
    'super', 'excelente', 'bien', 'todo bien', 'muy bien',
    'gracias', 'muchas gracias', 'mil gracias', 'gracias a ti', 'gracias equipo',
    'de nada', 'con gusto', 'por nada', 'adios', 'bye', 'nos vemos', 'hasta luego',
    'hasta manana', 'jaja', 'jajaja', 'jajajaja', 'jeje', 'jejeje', 'xd'
]);

const NON_PROJECT_UPPERCASE = new Set([
    'FIX', 'HOTFIX', 'RELEASE', 'DEPLOY', 'ROLLBACK', 'BUG', 'ERROR', 'FALLA',
    'INCIDENTE', 'CRASH', 'STOPPER', 'BLOCKER', 'QA', 'PR', 'OK', 'SOPORTE',
    'TESTING', 'FEATURE', 'MEJORA', 'REFACTOR', 'GIT', 'BRANCH', 'MERGE',
    'COMMIT', 'MAIN', 'MASTER', 'DEVELOP', 'TICKET', 'REPORTE', 'VALIDACION',
    'CERTIFICACION', 'APROBACION', 'PRODUCCION', 'VERSION', 'HISTORIA',
    'URGENTE', 'IMPORTANTE', 'NOTA', 'INFO', 'HTTP', 'HTTPS', 'JSON', 'URL', 'ID'
]);

const NOISE_LEADING_WORDS = new Set([
    'hola', 'buenas', 'buen', 'buenos', 'saludos', 'ok', 'okay', 'okey', 'vale',
    'dale', 'listo', 'entendido', 'enterado', 'enterada', 'perfecto', 'gracias',
    'muchas', 'mil', 'si', 'claro', 'genial', 'super', 'excelente', 'equipo'
]);

/**
 * Normaliza texto eliminando acentos y espacios redundantes.
 * @param {string} text
 * @returns {string}
 */
function normalizeText(text) {
    return String(text || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * Normaliza texto para comparación de duplicados.
 * @param {string} text
 * @returns {string}
 */
function normalizeForDedup(text) {
    return normalizeText(text).replace(/[!¡?¿.,;:]+$/g, '').trim();
}

/**
 * Determina si un mensaje corresponde únicamente a ruido conversacional
 * (saludos, confirmaciones simples, agradecimientos o charla informal) sin contenido técnico.
 * @param {string} content
 * @returns {boolean}
 */
function isConversationalNoise(content) {
    const raw = String(content || '').trim();
    if (!raw) return true;

    // Si contiene referencias técnicas claras (versiones, ramas, URLs, tickets, palabras clave), no es ruido
    if (hasTechnicalKeywords(raw) || extractVersions(raw).length > 0 || extractBranches(raw).length > 0) {
        return false;
    }
    if (/#\d+|\b[A-Z]{2,}-\d+\b|https?:\/\//i.test(raw)) {
        return false;
    }

    const stripped = normalizeText(raw)
        .replace(/[^\p{L}\p{N}\s]/gu, ' ')
        .replace(/\s+/g, ' ')
        .trim();

    if (!stripped) return true; // Solo emojis o puntuación
    if (/^(ja|je|ji|ha)+$/i.test(stripped)) return true;
    if (NOISE_PHRASES.has(stripped)) return true;

    // Evaluar frases cortas compuestas únicamente de términos de ruido (ej. "hola buenos dias gracias")
    const words = stripped.split(' ');
    if (words.length <= 6) {
        let idx = 0;
        let allNoise = true;
        while (idx < words.length) {
            const twoWord = idx + 1 < words.length ? `${words[idx]} ${words[idx + 1]}` : '';
            if (twoWord && NOISE_PHRASES.has(twoWord)) {
                idx += 2;
            } else if (NOISE_PHRASES.has(words[idx]) || NOISE_LEADING_WORDS.has(words[idx])) {
                idx += 1;
            } else {
                allNoise = false;
                break;
            }
        }
        if (allNoise) return true;
    }

    return false;
}

/**
 * Verifica si el texto contiene alguna palabra clave técnica priorizada.
 * @param {string} text
 * @returns {boolean}
 */
function hasTechnicalKeywords(text) {
    const normalized = normalizeText(text);
    for (const group of Object.values(TECHNICAL_KEYWORD_GROUPS)) {
        for (const keyword of group) {
            const normKw = normalizeText(keyword);
            const escaped = normKw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const regex = new RegExp(`\\b${escaped}\\b`, 'i');
            if (regex.test(normalized)) {
                return true;
            }
        }
    }
    return false;
}

/**
 * Filtra mensajes repetidos y ruido conversacional puro cuando existen mensajes relevantes.
 * Si toda la conversación es casual/ruido, conserva los mensajes deduplicados para no perder el resumen.
 * @param {Array<{sender: string, content: string}>} messages
 * @returns {Array<{sender: string, content: string}>}
 */
function filterConversationalNoise(messages) {
    if (!Array.isArray(messages) || messages.length === 0) return [];

    const deduped = [];
    const seenNormalized = new Set();

    for (const msg of messages) {
        const content = String(msg?.content || '').trim();
        if (!content) continue;
        const key = normalizeForDedup(content);
        if (key && seenNormalized.has(key)) {
            continue;
        }
        if (key) seenNormalized.add(key);
        deduped.push({
            sender: String(msg?.sender || 'Desconocido').trim(),
            content
        });
    }

    const substantive = deduped.filter(msg => !isConversationalNoise(msg.content));
    return substantive.length > 0 ? substantive : deduped;
}

/**
 * Limpia saludos y cierres informales al inicio o final de una línea con contenido útil.
 * @param {string} text
 * @returns {string}
 */
function stripConversationalWrappers(text) {
    return String(text || '')
        .replace(/^(?:hola(?:\s+(?:equipo|todos|chicos))?|buen(?:os|as)\s+(?:d[ií]as|tardes|noches))[,!.\s:-]*/i, '')
        .replace(/[,!.\s-]*(?:muchas\s+gracias|gracias(?:\s+a\s+todos)?|saludos)[,!.\s]*$/i, '')
        .trim();
}

/**
 * Detecta categorías técnicas y tipos de mensaje presentes en el texto.
 * @param {string} text
 * @returns {{messageTypes: string[], matchedKeywords: Record<string, string[]>}}
 */
function classifyTechnicalContent(text) {
    const raw = String(text || '');
    const normalized = normalizeText(raw);

    const messageTypes = [];
    for (const { type, pattern } of MESSAGE_TYPE_PATTERNS) {
        if (pattern.test(raw) && !messageTypes.includes(type)) {
            messageTypes.push(type);
        }
    }

    const matchedKeywords = {};
    for (const [category, keywords] of Object.entries(TECHNICAL_KEYWORD_GROUPS)) {
        const found = [];
        for (const kw of keywords) {
            const normKw = normalizeText(kw);
            const escaped = normKw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            if (new RegExp(`\\b${escaped}\\b`, 'i').test(normalized) && !found.includes(kw)) {
                found.push(kw);
            }
        }
        if (found.length > 0) {
            matchedKeywords[category] = found;
        }
    }

    return { messageTypes, matchedKeywords };
}

/**
 * Extrae versiones de software mencionadas (ej. v2.12.24.12, 1.4.0).
 * @param {string} text
 * @returns {string[]}
 */
function extractVersions(text) {
    const raw = String(text || '');
    const versions = new Set();

    const prefixedMatches = raw.match(/\bv\d+(?:\.\d+){1,4}(?:-[a-zA-Z0-9._-]+)?\b/gi) || [];
    for (const m of prefixedMatches) {
        versions.add(m.toLowerCase());
    }

    const contextualRegex = /\b(?:versi[oó]n|version|release)\s*[:/#-]?\s*(v?\d+(?:\.\d+){1,4}(?:-[a-zA-Z0-9._-]+)?)\b/gi;
    let match;
    while ((match = contextualRegex.exec(raw)) !== null) {
        const val = match[1].toLowerCase();
        versions.add(val.startsWith('v') ? val : `v${val}`);
    }

    return [...versions];
}

/**
 * Extrae nombres de ramas Git mencionadas.
 * @param {string} text
 * @returns {string[]}
 */
function extractBranches(text) {
    const raw = String(text || '');
    const branches = new Set();

    // Limpiar URLs para evitar falsos positivos con rutas web
    const withoutUrls = raw.replace(/https?:\/\/\S+/gi, ' ');

    const slashBranchRegex = /\b((?:[a-zA-Z0-9_-]+\/){1,4}[a-zA-Z0-9._-]+)\b/g;
    let match;
    while ((match = slashBranchRegex.exec(withoutUrls)) !== null) {
        const candidate = match[1];
        // Ignorar fechas tipo 30/11/2026 o fracciones puramente numéricas
        if (/^\d+(?:\/\d+)+$/.test(candidate)) continue;
        // Ignorar pares cortos tipo "llamada/reunión" o "n/a" o "c/u"
        const segments = candidate.split('/');
        if (segments.some(s => s.length < 2)) continue;
        const firstSeg = segments[0].toLowerCase();
        const isKnownPrefix = /^(release|hotfix|feature|feat|bugfix|fix|redteam|dev|develop|support|soporte|chore|ops|infra|qa|test|ci)$/.test(firstSeg);
        const hasMultiSlashOrSlug = segments.length >= 3 || candidate.includes('-') || candidate.includes('_') || /\bv?\d+\.\d+/.test(candidate);
        if (isKnownPrefix || hasMultiSlashOrSlug) {
            branches.add(candidate);
        }
    }

    // Ramas principales cuando hay contexto Git/técnico
    const hasGitOrTechContext = /\b(rama|branch|merge|pull request|commit|git|release|hotfix|deploy|fix)\b/i.test(raw);
    if (hasGitOrTechContext) {
        const mainBranches = raw.match(/\b(develop|main|master)\b/gi) || [];
        for (const b of mainBranches) {
            branches.add(b.toLowerCase());
        }
    }

    return [...branches];
}

/**
 * Extrae proyectos o sistemas involucrados en la conversación.
 * @param {string} text
 * @param {string[]} branches
 * @returns {string[]}
 */
function extractProjectsAndSystems(text, branches = []) {
    const raw = String(text || '');
    const projects = new Set();

    const explicitRegex = /\b(?:proyecto|sistema|plataforma|aplicaci[oó]n|app|servicio|m[oó]dulo|repositorio|repo)\s+(?:de\s+|del\s+)?([A-Za-z0-9_-]{2,30})\b/gi;
    let match;
    while ((match = explicitRegex.exec(raw)) !== null) {
        const name = match[1];
        if (!NON_PROJECT_UPPERCASE.has(name.toUpperCase())) {
            projects.add(name);
        }
    }

    // Identificadores en mayúsculas en encabezados técnicos (ej. "BLOGUI SOPORTE FIX")
    const upperMatches = raw.match(/\b[A-Z][A-Z0-9_-]{2,20}\b/g) || [];
    for (const token of upperMatches) {
        if (!NON_PROJECT_UPPERCASE.has(token) && !/^V\d+/.test(token)) {
            projects.add(token);
        }
    }

    // Corroborar segmentos de ramas si coinciden con palabras del texto (ej. redteam/blogui/...)
    for (const branch of branches) {
        const segments = branch.split('/');
        if (segments.length >= 3) {
            const candidate = segments[1];
            if (candidate && candidate.length >= 3 && !NON_PROJECT_UPPERCASE.has(candidate.toUpperCase())) {
                const existingUpper = [...projects].find(p => p.toLowerCase() === candidate.toLowerCase());
                if (!existingUpper && new RegExp(`\\b${candidate}\\b`, 'i').test(raw)) {
                    projects.add(candidate);
                }
            }
        }
    }

    return [...projects];
}

/**
 * Extrae fechas o plazos mencionados en español.
 * @param {string} text
 * @returns {string[]}
 */
function extractDates(text) {
    const raw = String(text || '');
    const dates = new Set();

    const fullSpanishDate = /\b(\d{1,2}\s+de\s+(?:enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|setiembre|octubre|noviembre|diciembre)(?:\s+(?:de|del)\s+\d{4})?)\b/gi;
    let match;
    while ((match = fullSpanishDate.exec(raw)) !== null) {
        dates.add(match[1].trim());
    }

    const numericDate = /\b(\d{4}-\d{2}-\d{2}|\d{1,2}\/\d{1,2}\/\d{2,4})\b/g;
    while ((match = numericDate.exec(raw)) !== null) {
        dates.add(match[1].trim());
    }

    const relativeTerms = ['hoy', 'mañana', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado', 'domingo', 'próxima semana', 'proxima semana', 'fin de mes'];
    const normalized = normalizeText(raw);
    for (const term of relativeTerms) {
        const normTerm = normalizeText(term);
        if (new RegExp(`\\b${normTerm}\\b`, 'i').test(normalized)) {
            dates.add(term);
        }
    }

    return [...dates];
}

/**
 * Analiza una conversación normalizada para extraer señales operativas y técnicas.
 * @param {Array<{sender: string, content: string}>} messages
 */
function selectMessagesWithinBudget(messages, maxChars) {
    const perMessage = messages.map((message, index) => {
        const classification = classifyTechnicalContent(message.content);
        const versions = extractVersions(message.content);
        const branches = extractBranches(message.content);
        const dates = extractDates(message.content);
        const projects = extractProjectsAndSystems(message.content, branches);
        const keywordCount = Object.values(classification.matchedKeywords).reduce((count, keywords) => count + keywords.length, 0);
        return {
            message,
            index,
            ...classification,
            versions,
            branches,
            dates,
            projects,
            score: classification.messageTypes.length * 3 + keywordCount + (versions.length + branches.length + dates.length + projects.length) * 2
        };
    });
    const candidates = perMessage.flatMap(({ index, score }) => {
        const selected = score > 0 ? [{ index, score }] : [];
        if (score > 0) {
            for (const neighbor of [index - 1, index + 1]) {
                if (neighbor >= 0 && neighbor < messages.length && perMessage[neighbor].score === 0) {
                    selected.push({ index: neighbor, score: 1 });
                }
            }
        }
        return selected;
    });
    const uniqueCandidates = new Map(candidates.map(candidate => [candidate.index, candidate]));
    if (uniqueCandidates.size === 0) {
        for (let index = 0; index < messages.length; index++) uniqueCandidates.set(index, { index, score: 0 });
    }
    const selected = new Map();
    let selectedJsonChars = 2;
    for (const { index } of [...uniqueCandidates.values()].sort((a, b) => b.score - a.score || b.index - a.index)) {
        const message = messages[index];
        const separatorChars = selected.size ? 1 : 0;
        const availableChars = maxChars - selectedJsonChars - separatorChars;
        const messageChars = JSON.stringify(message).length;
        if (messageChars > availableChars) continue;
        selected.set(index, message);
        selectedJsonChars += messageChars + separatorChars;
    }
    const selectedMessages = [...selected.entries()].sort(([a], [b]) => a - b).map(([, message]) => message);
    return selectedMessages;
}

function analyzeTechnicalConversation(messages, maxChars = null) {
    const cleanedMessages = filterConversationalNoise(messages);
    const combinedText = cleanedMessages.map(m => m.content).join('\n');
    const { messageTypes, matchedKeywords } = classifyTechnicalContent(combinedText);
    const versions = extractVersions(combinedText);
    const branches = extractBranches(combinedText);
    const projects = extractProjectsAndSystems(combinedText, branches);
    const dates = extractDates(combinedText);
    const activeParticipants = [...new Set(cleanedMessages.map(m => m.sender).filter(Boolean))];
    const isTechnical = messageTypes.length > 0 ||
        Object.keys(matchedKeywords).length > 0 ||
        versions.length > 0 ||
        branches.length > 0;
    const selectedMessages = Number.isFinite(maxChars)
        ? selectMessagesWithinBudget(cleanedMessages, Math.max(3, Math.floor(maxChars)))
        : cleanedMessages;

    return {
        cleanedMessages,
        selectedMessages,
        activeParticipants,
        isTechnical,
        messageTypes,
        matchedKeywords,
        versions,
        branches,
        projects,
        dates
    };
}

module.exports = {
    MAX_SUMMARY_INPUT_CHARS,
    TECHNICAL_KEYWORD_GROUPS,
    MESSAGE_TYPE_PATTERNS,
    normalizeText,
    isConversationalNoise,
    hasTechnicalKeywords,
    filterConversationalNoise,
    stripConversationalWrappers,
    classifyTechnicalContent,
    extractVersions,
    extractBranches,
    extractProjectsAndSystems,
    extractDates,
    analyzeTechnicalConversation
};
