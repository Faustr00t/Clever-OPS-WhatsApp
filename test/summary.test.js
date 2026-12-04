const test = require('node:test');
const assert = require('node:assert/strict');
const SummaryService = require('../services/summary/SummaryService');
const MockSummaryProvider = require('../services/summary/MockSummaryProvider');
const {
    normalizeText,
    isConversationalNoise,
    filterConversationalNoise,
    classifyTechnicalContent,
    extractVersions,
    extractBranches,
    extractDates,
    analyzeTechnicalConversation
} = require('../services/summary/technicalAnalysis');

test('SummaryService normaliza mensajes antes de llamar al proveedor', async () => {
    let received;
    class RecordingProvider {
        async generateSummary(messages) {
            received = messages;
            return { topic: 'Resumen', participants: ['Ana', 1], stoppers: ['Bloqueo', ' '] };
        }
    }
    const service = new SummaryService(new RecordingProvider());
    const result = await service.generateSummary([
        null,
        'ignorado',
        { sender: ' Ana ', content: '  Revisar deploy  ' },
        { sender: '', content: ' ' },
        { content: 'Listo' }
    ]);

    assert.deepEqual(received, [
        { sender: 'Ana', content: 'Revisar deploy' },
        { sender: 'Desconocido', content: 'Listo' }
    ]);
    assert.equal(service.getProviderName(), 'RecordingProvider');
    assert.deepEqual(result.participants, ['Ana']);
    assert.deepEqual(result.stoppers, ['Bloqueo']);
    assert.match(result.rawSummary, /Tema principal: Resumen/);
});

test('SummaryService no llama al proveedor cuando no quedan mensajes con contenido', async () => {
    class ShouldNotRun {
        async generateSummary() { assert.fail('El proveedor no debía ejecutarse'); }
    }
    const result = await new SummaryService(new ShouldNotRun()).generateSummary([null, {}, { content: '  ' }]);
    assert.equal(result.topic, 'Sin mensajes suficientes');
    assert.deepEqual(result.participants, []);
});

test('SummaryService valida el proveedor y el tipo de entrada', async () => {
    assert.throws(() => new SummaryService({}), /generateSummary/);
    const service = new SummaryService();
    await assert.rejects(service.generateSummary({}), /arreglo de mensajes/);
    await assert.rejects(service.generateSummary(Array(51).fill({ sender: 'A', content: 'x' })), /hasta 50 mensajes/);
});

test('SummaryService acepta los límites de mensajes, remitente, mensaje y contenido total', async () => {
    const service = new SummaryService({ async generateSummary() { return {}; } });
    await assert.doesNotReject(service.generateSummary(Array(50).fill({ sender: 'A', content: 'x' })));
    await assert.doesNotReject(service.generateSummary([{ sender: 'A'.repeat(120), content: 'x' }]));
    await assert.doesNotReject(service.generateSummary([{ sender: 'A', content: 'x'.repeat(5000) }]));
    await assert.doesNotReject(service.generateSummary(Array(4).fill({ sender: 'A', content: 'x'.repeat(4999) })));
});

test('SummaryService rechaza remitentes, mensajes y contenido total que exceden sus límites', async () => {
    const service = new SummaryService({ async generateSummary() { return {}; } });
    await assert.rejects(service.generateSummary([{ sender: 'A'.repeat(121), content: 'x' }]), /remitente.*120/);
    await assert.rejects(service.generateSummary([{ sender: 'A', content: 'x'.repeat(5001) }]), /mensaje.*5000/);
    const overTotal = [
        ...Array(4).fill({ sender: 'A', content: 'x'.repeat(3999) }),
        { sender: 'A', content: 'x'.repeat(4000) }
    ];
    await assert.rejects(service.generateSummary(overTotal), /total.*20000/);
});

test('technicalAnalysis normaliza acentos y reconoce ruido sin descartar contenido técnico', () => {
    assert.equal(normalizeText('  ÁRBOL   DEPLOY  '), 'arbol deploy');
    assert.equal(isConversationalNoise('Hola, muchas gracias!'), true);
    assert.equal(isConversationalNoise('ok, deploy v2.4.1'), false);
});

test('technicalAnalysis deduplica mensajes y conserva conversación solo casual si no hay contenido técnico', () => {
    assert.deepEqual(filterConversationalNoise([
        { sender: 'Ana', content: 'Hola' },
        { sender: 'Ana', content: 'Deploy v2.4.1 publicado' },
        { sender: 'Luis', content: 'deploy v2.4.1 publicado!' },
        { sender: 'Luis', content: 'Gracias' }
    ]), [{ sender: 'Ana', content: 'Deploy v2.4.1 publicado' }]);
    assert.deepEqual(filterConversationalNoise([
        { sender: 'Ana', content: 'Hola' },
        { sender: 'Luis', content: 'Hola!' }
    ]), [{ sender: 'Ana', content: 'Hola' }]);
});

test('technicalAnalysis clasifica tipos y extrae versiones, ramas y fechas', () => {
    assert.deepEqual(classifyTechnicalContent('Bug en deploy; revisar QA').messageTypes, ['Bug', 'Testing', 'Deploy']);
    assert.deepEqual(extractVersions('release 2.4.1 y v3.1.0'), ['v3.1.0', 'v2.4.1']);
    assert.deepEqual(extractBranches('merge feature/login-fix into main'), ['feature/login-fix', 'main']);
    assert.deepEqual(extractDates('Entrega 2026-12-03 y 4/12/2026'), ['2026-12-03', '4/12/2026']);
});

test('technicalAnalysis resume participantes y marca conversaciones técnicas', () => {
    const analysis = analyzeTechnicalConversation([
        { sender: 'Ana', content: 'Hola' },
        { sender: 'Ana', content: 'El bug bloquea deploy v2.4.1' },
        { sender: 'Luis', content: 'Deploy v2.4.1' }
    ]);
    assert.equal(analysis.isTechnical, true);
    assert.deepEqual(analysis.activeParticipants, ['Ana', 'Luis']);
    assert.deepEqual(analysis.versions, ['v2.4.1']);
});

test('MockSummaryProvider devuelve estructura vacía para entrada vacía', async () => {
    const result = await new MockSummaryProvider().generateSummary([]);
    assert.equal(result.topic, 'Sin mensajes suficientes');
    assert.deepEqual(result.participants, []);
    assert.deepEqual(result.stoppers, []);
});

test('MockSummaryProvider resume actividad técnica, participantes y bloqueos', async () => {
    const result = await new MockSummaryProvider().generateSummary([
        { sender: 'Ana', content: 'El bug bloquea el deploy v2.4.1 del proyecto BLOGUI.' },
        { sender: 'Luis', content: 'Corregir bug en feature/login-fix antes del deploy.' }
    ]);
    assert.match(result.topic, /despliegue/);
    assert.match(result.topic, /v2\.4\.1/);
    assert.deepEqual(result.participants, ['Ana', 'Luis']);
    assert.ok(result.stoppers.some(line => line.includes('bloquea')));
    assert.match(result.pendingTasks, /Corregir bug/);
});

test('MockSummaryProvider conserva el flujo general para una reunión', async () => {
    const result = await new MockSummaryProvider().generateSummary([
        { sender: 'Ana', content: 'Tenemos una llamada mañana para revisar el plan.' }
    ]);
    assert.equal(result.topic, 'Coordinación de reunión');
    assert.deepEqual(result.participants, ['Ana']);
    assert.equal(result.detectedDates, 'mañana');
});
