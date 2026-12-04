const test = require('node:test');
const assert = require('node:assert/strict');
const SummaryService = require('../services/summary/SummaryService');
const MockSummaryProvider = require('../services/summary/MockSummaryProvider');
const {
    GroupMonitorService,
    prepareMessagesForSummary
} = require('../services/dashboard/GroupMonitorService');

test('GroupMonitorService sincroniza solo grupos y marca cambios recientes como desactualizados', () => {
    const monitor = new GroupMonitorService(new SummaryService(new MockSummaryProvider()));

    const initial = monitor.syncGroups([
        { id: '111@c.us', name: 'Contacto Individual', isGroup: false, timestamp: 1000, unreadCount: 1, lastMessage: 'Hola' },
        { id: 'g1@g.us', name: 'Equipo Backend', isGroup: true, timestamp: 2000, unreadCount: 2, lastMessage: 'Deploy listo' },
        { id: 'g2@g.us', name: 'QA', isGroup: true, timestamp: 1500, unreadCount: 0, lastMessage: 'Pruebas ok' }
    ]);

    assert.equal(initial.length, 2);
    assert.equal(initial[0].id, 'g1@g.us');
    assert.equal(initial[0].analysisStatus, 'pending');
    assert.equal(initial[1].id, 'g2@g.us');

    // Simular un análisis completado y luego llegada de actividad más reciente
    monitor.groups.get('g1@g.us').analysisStatus = 'completed';
    monitor.groups.get('g1@g.us').summary = { topic: 'Deploy', participants: [], pendingTasks: '-', detectedDates: '-', stoppers: [] };

    const updated = monitor.syncGroups([
        { id: 'g1@g.us', name: 'Equipo Backend', isGroup: true, timestamp: 3000, unreadCount: 3, lastMessage: 'Nuevo error 500' },
        { id: 'g2@g.us', name: 'QA', isGroup: true, timestamp: 1500, unreadCount: 0, lastMessage: 'Pruebas ok' }
    ]);

    assert.equal(updated[0].analysisStatus, 'outdated');
    assert.equal(updated[0].unreadCount, 3);
});

test('GroupMonitorService actualiza contador y estado cuando llega un nuevo mensaje en tiempo real', () => {
    const monitor = new GroupMonitorService(new SummaryService(new MockSummaryProvider()));
    monitor.syncGroups([
        { id: 'g1@g.us', name: 'Ops', isGroup: true, timestamp: 1000, unreadCount: 0, lastMessage: 'Inicio' }
    ]);
    monitor.groups.get('g1@g.us').recentMessagesCount = 12;
    monitor.groups.get('g1@g.us').analysisStatus = 'completed';

    const ignored = monitor.onNewMessage({ chatId: 'otro@c.us', body: 'Hola', timestamp: 2000 });
    assert.equal(ignored, null);

    const updated = monitor.onNewMessage({ chatId: 'g1@g.us', body: 'Falla en API', timestamp: 2500 });
    assert.equal(updated.recentMessagesCount, 13);
    assert.equal(updated.analysisStatus, 'outdated');
    assert.equal(updated.lastMessage, 'Falla en API');
    assert.equal(updated.lastActivity, 2500);
});

test('GroupMonitorService analiza un grupo, calcula mensajes recientes y guarda resumen en caché', async () => {
    const monitor = new GroupMonitorService(new SummaryService(new MockSummaryProvider()));
    monitor.syncGroups([
        { id: 'g1@g.us', name: 'Soporte N2', isGroup: true, timestamp: 1000, unreadCount: 0, lastMessage: '' }
    ]);

    let fetchCalls = 0;
    const fakeClient = {
        async getChatById(id) {
            assert.equal(id, 'g1@g.us');
            return {
                id: { _serialized: 'g1@g.us' },
                isGroup: true,
                name: 'Soporte N2',
                async fetchMessages() {
                    fetchCalls++;
                    return [
                        { fromMe: false, _data: { notifyName: 'Carlos' }, body: 'El bug en login bloquea el release v1.2.0', timestamp: 10 },
                        { fromMe: true, body: 'Lo reviso hoy mismo', timestamp: 11 }
                    ];
                }
            };
        }
    };

    const updates = [];
    const result = await monitor.analyzeGroup(fakeClient, 'g1@g.us', {
        onUpdate: (g) => updates.push(g.analysisStatus)
    });

    assert.equal(fetchCalls, 1);
    assert.equal(result.analysisStatus, 'completed');
    assert.equal(result.recentMessagesCount, 2);
    assert.equal(result.hasMoreRecentMessages, false);
    assert.equal(result.provider, 'MockSummaryProvider');
    assert.ok(result.summary.topic.length > 0);
    assert.deepEqual(updates, ['analyzing', 'completed']);

    // Segunda llamada sin force debe devolver el resultado en caché sin volver a consultar mensajes
    const cached = await monitor.analyzeGroup(fakeClient, 'g1@g.us', { force: false });
    assert.equal(fetchCalls, 1);
    assert.equal(cached.analysisStatus, 'completed');
});

test('GroupMonitorService marca como empty cuando no hay mensajes de texto', async () => {
    const monitor = new GroupMonitorService(new SummaryService(new MockSummaryProvider()));
    const fakeClient = {
        async getChatById() {
            return {
                isGroup: true,
                name: 'Grupo Vacío',
                async fetchMessages() {
                    return [];
                }
            };
        }
    };

    const result = await monitor.analyzeGroup(fakeClient, 'empty@g.us');
    assert.equal(result.analysisStatus, 'empty');
    assert.equal(result.recentMessagesCount, 0);
    assert.equal(result.summary, null);
});

test('prepareMessagesForSummary respeta el límite de caracteres y limpia @lid', () => {
    const prepared = prepareMessagesForSummary([
        { fromMe: false, author: '123456@lid', body: '   ' },
        { fromMe: false, _data: { notifyName: 'Laura' }, body: 'A'.repeat(6000) },
        { fromMe: true, body: 'Mensaje reciente' }
    ], 'Grupo');

    assert.equal(prepared.length, 2);
    assert.equal(prepared[0].sender, 'Laura');
    assert.equal(prepared[0].content.length, 5000);
    assert.deepEqual(prepared[1], { sender: 'Tú', content: 'Mensaje reciente' });
});
