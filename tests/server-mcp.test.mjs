import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, linkSync, symlinkSync } from 'node:fs';
import { mkdir, readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { WebSocket } from 'ws';
import { Archive, runProfileAction, validateProfile } from '../dist/profiles.mjs';
import { Bridge } from '../dist/server/bridge.mjs';
import { createMcpServer, todayStamp } from '../dist/server/tools.mjs';
import { WorkingCopies } from '../dist/server/excel-locate.mjs';
import { readCells, tempDir, writeFixture } from './helpers/xlsx.mjs';

const hash = async path => createHash('sha256').update(await readFile(path)).digest('hex');

const FRAME = {
  id: '1:1', name: 'Hero_IT', label: 'Hero_IT', baseName: 'Hero', width: 1080, height: 1920, sourceLanguage: 'EN',
  textLayers: [
    { id: 't1', key: 'headline', text: 'Scopri la nuova collezione', markup: 'Scopri la nuova collezione' },
    { id: 't2', key: 'cta', text: 'Acquista ora', markup: 'Acquista ora' },
    { id: 't3', key: 'legal', text: 'Termini applicabili', markup: 'Termini applicabili' }
  ]
};

// Gli export che il vero plugin produrrebbe: testo della lingua, altrimenti lingua base, altrimenti principale;
// le righe non attive restano al testo originale. `manual` simula le correzioni fatte a mano in Figma.
function exportsFrom(payload, manual = {}) {
  const result = {};
  for (const row of payload.rows) {
    result[row.key] = {};
    for (const language of payload.targets) {
      const candidates = [language, language.split('_')[0], payload.primary];
      result[row.key][language] = row.translate
        ? row.values[candidates.find(code => row.values[code]?.trim())]
        : row.values[payload.primary];
    }
  }
  for (const [key, languages] of Object.entries(manual)) Object.assign(result[key] ?? (result[key] = {}), languages);
  return result;
}

// Plugin finto: risponde come farebbe il vero, con selezione, piano di generazione, export correnti e archivio dei profili.
// `current()` è lo stato del test in corso (sostituibile con connectPlugin); l'archivio resta lo stesso per tutto il test.
function fakePlugin(bridge, current, archive) {
  const calls = [];
  const ws = new WebSocket(`ws://127.0.0.1:${bridge.port}`);
  ws.on('open', () => ws.send(JSON.stringify({ hello: 'figma-auto-fill-plugin' })));
  ws.on('message', raw => {
    const request = JSON.parse(String(raw));
    const state = current();
    calls.push(request);
    const reply = data => ws.send(JSON.stringify({ id: request.id, ok: true, data }));
    if (request.command === 'profiles') {
      try { reply(runProfileAction(archive, request.payload).data); }
      catch (error) { ws.send(JSON.stringify({ id: request.id, ok: false, error: error.message })); }
    } else if (request.command === 'snapshot') {
      const generated = request.payload?.frameIds;
      reply({ frames: [{ ...(state.frame ?? FRAME), ...(generated ? { existingTranslations: state.exports } : {}) }] });
    } else if (request.command === 'ui-state') {
      if (state.ui) reply(state.ui);
      else ws.send(JSON.stringify({ id: request.id, ok: false, error: 'Questa versione del plugin non espone lo stato della UI' }));
    } else if (request.command === 'plan') {
      reply({ replacements: state.existing, selections: [] });
    } else if (request.command === 'generate') {
      state.generated = request.payload;
      state.exports = exportsFrom(request.payload, state.manual);
      reply({ names: ['Hero_IT', 'Hero_EN', 'Hero_DE'], warnings: ['Hero_IT / cta / DE: usato IT'] });
    }
  });
  return { ws, calls };
}

const waitConnected = async bridge => { for (let i = 0; i < 100 && !bridge.connected; i++) await new Promise(resolve => setTimeout(resolve, 10)); };

async function setup({ plugin = true, bases = [], searchRoots, copies } = {}) {
  const { dir, cleanup } = await tempDir();
  const bridge = new Bridge({ port: 0 });
  await bridge.start();
  const server = createMcpServer({ bridge, now: () => new Date(2026, 10, 9), excelSearchRoots: searchRoots?.(dir) ?? [join(dir, 'nessuna-cartella')], workingCopies: copies?.(dir) });
  const client = new Client({ name: 'test', version: '1.0.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: args });
    const text = result.content[0].text;
    return { isError: Boolean(result.isError), text, data: result.isError ? null : JSON.parse(text) };
  };
  const archive = new Archive(bases.map(validateProfile));
  let state = { existing: [], exports: {} };
  let fake = null;
  const connectPlugin = async next => {
    if (next) state = next;
    if (!fake) { fake = fakePlugin(bridge, () => state, archive); await waitConnected(bridge); }
    return fake;
  };
  if (plugin) await connectPlugin();
  return { dir, bridge, call, client, connectPlugin, archive, close: async () => { fake?.ws.close(); await client.close(); await bridge.close(); await cleanup(); } };
}

test('espone gli strumenti e il prompt localizza-frame con i passi nell\'ordine previsto', async () => {
  const env = await setup();
  try {
    const tools = (await env.client.listTools()).tools.map(tool => tool.name);
    for (const name of ['bridge_status', 'get_selection', 'list_brand_profiles', 'get_brand_profile', 'save_brand_profile', 'export_brand_profile',
      'import_brand_profile', 'analyze_client_excel', 'load_translations', 'match_selection', 'confirm_matches', 'generate_exports', 'write_updated_excel',
      'list_empty_cells', 'save_ai_translations', 'clear_brand', 'pending_profile_updates', 'apply_profile_updates']) assert.ok(tools.includes(name), name);
    const prompts = (await env.client.listPrompts()).prompts;
    assert.deepEqual(prompts.map(prompt => prompt.name), ['localizza-frame']);
    assert.ok(!prompts[0].arguments?.length, 'nessun argomento: Claude Desktop non deve mostrare un modulo da compilare');
    const prompt = await env.client.getPrompt({ name: 'localizza-frame' });
    const text = prompt.messages[0].content.text;
    const order = ['EXCEL CLIENTE', 'BRAND', 'SELEZIONE', 'ABBINAMENTO', 'GENERAZIONE', 'EXCEL AGGIORNATO', 'TRADUZIONE AI', 'REFERENCE'].map(label => text.indexOf(label));
    assert.ok(order.every((position, index) => position > (order[index - 1] ?? -1)), 'i passi devono comparire in ordine');
    assert.match(text, /SOLO se il designer vuole/);
    assert.match(text, /incongruenza.*NON decidere da solo.*fai una domanda/s);
    assert.match(text, /senza Brand/);
  } finally { await env.close(); }
});

test('dice all\'agente che in Figma scrive solo il plugin: niente link del file né altri MCP Figma', async () => {
  const env = await setup();
  try {
    const instructions = env.client.getInstructions() ?? '';
    assert.match(instructions, /plugin/);
    assert.match(instructions, /use_figma/);
    assert.match(instructions, /link|file key|fileKey/i);
    const text = (await env.client.getPrompt({ name: 'localizza-frame' })).messages[0].content.text;
    assert.match(text, /use_figma/);
    const tools = (await env.client.listTools()).tools;
    assert.match(tools.find(tool => tool.name === 'generate_exports').description, /non serve il link/i);
  } finally { await env.close(); }
});

test('Excel allegato alla chat: il server lo trova sul Mac dal nome del file, anche con il percorso cloud', async () => {
  const env = await setup({ plugin: false, searchRoots: dir => [join(dir, 'Downloads'), join(dir, 'Desktop')] });
  try {
    await mkdir(join(env.dir, 'Downloads', 'campagna'), { recursive: true });
    await mkdir(join(env.dir, 'Desktop'), { recursive: true });
    const rows = [{ name: 'S', rows: [['Italiano'], ['a']] }];
    const excel = await writeFixture(join(env.dir, 'Downloads', 'campagna', 'Aurora FW26.xlsx'), rows);
    const byName = await env.call('analyze_client_excel', { file_name: 'Aurora FW26.xlsx' });
    assert.equal(byName.isError, false, byName.text);
    assert.equal(byName.data.path, excel);
    const cloud = await env.call('analyze_client_excel', { path: '/mnt/user-data/uploads/Aurora FW26.xlsx' });
    assert.equal(cloud.isError, false, cloud.text);
    assert.equal(cloud.data.path, excel);
    const missing = await env.call('analyze_client_excel', { file_name: 'Altro.xlsx' });
    assert.equal(missing.isError, true);
    assert.match(missing.text, /non è sul Mac.*percorso completo/s);
    await writeFixture(join(env.dir, 'Desktop', 'Aurora FW26 (1).xlsx'), rows);
    const twice = await env.call('analyze_client_excel', { file_name: 'Aurora FW26.xlsx' });
    assert.equal(twice.isError, true);
    assert.match(twice.text, /Più file.*Desktop.*campagna|Più file.*campagna.*Desktop/s);
  } finally { await env.close(); }
});

test('l\'Excel si analizza da una copia temporanea in excel-clienti/, che sparisce a fine sessione; la copia aggiornata va accanto all\'originale', async () => {
  let copies;
  const env = await setup({ searchRoots: dir => [join(dir, 'Downloads')], copies: dir => (copies = new WorkingCopies(join(dir, 'excel-clienti'), 4242)) });
  try {
    await mkdir(join(env.dir, 'Downloads'), { recursive: true });
    await mkdir(join(env.dir, 'excel-clienti', 'temp-999999'), { recursive: true }); // avanzo di una sessione morta
    const mine = await writeFixture(join(env.dir, 'excel-clienti', 'mio.xlsx'), [{ name: 'S', rows: [['EN'], ['x']] }]);
    const original = await writeFixture(join(env.dir, 'Downloads', 'Cliente.xlsx'), [{ name: 'Testi', rows: [
      ['ID', 'EN', 'IT', 'DE'],
      ['h1', 'Discover the new collection', 'Scopri la nuova collezione', 'Entdecke die neue Kollektion'],
      ['c1', 'Shop now', 'Acquista ora', '']
    ] }]);
    const before = await hash(original);
    await copies.cleanStale();
    assert.equal(existsSync(join(env.dir, 'excel-clienti', 'temp-999999')), false, 'avanzi eliminati');
    assert.equal(existsSync(mine), true, 'i file del designer restano');

    const analysis = await env.call('analyze_client_excel', { file_name: 'Cliente.xlsx' });
    assert.equal(analysis.isError, false, analysis.text);
    const copy = join(env.dir, 'excel-clienti', 'temp-4242', 'Cliente.xlsx');
    assert.equal(analysis.data.path, original);
    assert.equal(analysis.data.workingCopy.path, copy);
    assert.equal(await hash(copy), before);

    await env.call('match_selection');
    const written = await env.call('write_updated_excel');
    assert.equal(written.isError, false, written.text);
    assert.equal(written.data.output, join(env.dir, 'Downloads', 'Cliente_updated.xlsx'));
    assert.equal(await hash(original), before, 'l\'originale non cambia');

    copies.releaseAll();
    assert.equal(existsSync(join(env.dir, 'excel-clienti', 'temp-4242')), false);
    assert.equal(existsSync(mine), true);
    assert.equal(existsSync(written.data.output), true, 'la copia aggiornata resta');
  } finally { await env.close(); }
});

test('traduzioni dalla chat o da un allegato: arrivano al plugin senza Excel sul Mac, e niente Excel aggiornato', async () => {
  const env = await setup();
  const state = { existing: [], exports: {} };
  try {
    await env.connectPlugin(state);
    assert.match((await env.call('load_translations', { table: [['Testo', 'Note'], ['ciao', '']] })).text, /Nessuna colonna lingua/);
    const loaded = (await env.call('load_translations', {
      source_name: 'brief.pdf',
      table: [
        ['ID', 'IT', 'EN', 'de', 'Note'],
        ['H1', 'Scopri la nuova collezione', 'Discover the new collection', 'Entdecke die neue Kollektion', 'titolo'],
        ['C1', 'Acquista ora', 'Shop now', null, ''],
        ['L1', 'Termini applicabili', 'Terms apply', 'Es gelten die AGB']
      ]
    })).data;
    assert.equal(loaded.source, 'brief.pdf');
    assert.deepEqual(loaded.analysis.languageColumns.map(item => `${item.letter}:${item.code}`), ['B:IT', 'C:EN', 'D:DE']);
    assert.equal(loaded.analysis.idColumn, 1);
    assert.equal(loaded.brand.decision, 'no-brand');

    const match = (await env.call('match_selection')).data;
    assert.deepEqual([match.summary.exact, match.summary.orphans], [3, 0]);
    assert.equal(match.sourceChoice.language, 'IT');
    assert.deepEqual(match.languages.needed, ['IT', 'EN', 'DE']);
    const done = (await env.call('generate_exports', { page: 'export', section_mode: 'none' })).data;
    assert.equal(done.status, 'done');
    assert.deepEqual(state.generated.targets, ['IT', 'EN', 'DE']);
    assert.equal(state.generated.rows.find(row => row.key === 'cta').values.EN, 'Shop now');

    assert.match((await env.call('write_updated_excel')).text, /dalla chat/);
    assert.equal((await env.call('list_empty_cells')).data.count, 1, 'la Traduzione AI resta disponibile');
    assert.equal((await env.call('pending_profile_updates')).data.mode, 'none');
    assert.deepEqual(await readdir(env.dir), [], 'nessun file scritto sul Mac');
  } finally { await env.close(); }
});

test('senza plugin: stato non collegato ed errore esplicito; l\'analisi funziona senza Brand', async () => {
  const env = await setup({ plugin: false });
  try {
    assert.equal((await env.call('bridge_status')).data.connected, false);
    const selection = await env.call('get_selection');
    assert.equal(selection.isError, true);
    assert.match(selection.text, /non è collegato/);
    const excel = await writeFixture(join(env.dir, 'c.xlsx'), [{ name: 'S', rows: [['Italiano'], ['a']] }]);
    const analysis = await env.call('analyze_client_excel', { path: excel });
    assert.equal(analysis.isError, false, analysis.text);
    assert.equal(analysis.data.brand.decision, 'no-brand');
    assert.ok(analysis.data.warnings.some(item => /Profili brand non disponibili.*non è collegato/.test(item)));
    const profiles = await env.call('list_brand_profiles');
    assert.equal(profiles.isError, true);
    assert.match(profiles.text, /non è collegato/);
  } finally { await env.close(); }
});

test('dialogo completo: brand → Excel → lingue → abbinamento → generazione (conflitto) → Excel aggiornato → traduzione AI', async () => {
  const env = await setup();
  const state = {
    existing: [{ id: '9:1', name: 'Hero_EN', language: 'EN' }],
    exports: {},
    manual: { cta: { DE: 'Jetzt kaufen' } } // il designer corregge a mano il tedesco dopo la generazione
  };
  try {
    const excel = await writeFixture(join(env.dir, 'cliente.xlsx'), [{
      name: 'Campagna AW26',
      rows: [
        ['ID', 'Italiano', 'English', 'Deutsch', 'Français', 'Note'],
        ['H1', 'Scopri la nuova collezione!', 'Discover the new collection', 'Entdecke die neue Kollektion', '', 'ok'],
        ['C1', 'Acquista ora', 'Shop now', '', '', ''],
        ['X1', 'Testo non usato dai frame', 'Text not used by the frames', '', '', '']
      ]
    }]);
    const original = await hash(excel);

    // 1. Brand
    assert.deepEqual((await env.call('list_brand_profiles')).data.brands, []);
    const brand = await env.call('save_brand_profile', {
      name: 'Acme', primaryLanguage: 'IT', languages: ['IT', 'EN', 'DE', 'FR'], naming: { template: '{Nome}-{Lingua}' }, sections: 'locale',
      glossary: [{ term: 'collezione', translations: { DE: 'Kollektion' } }]
    });
    assert.equal(brand.data.sections, 'locale');
    assert.equal((await env.call('get_brand_profile', { name: 'Acme' })).data.naming.template, '{Nome}-{Lingua}');
    assert.match((await env.call('get_brand_profile', { name: 'Nope' })).text, /non trovato.*Acme/);

    // 2. Excel cliente + conferma lingue
    const analysis = (await env.call('analyze_client_excel', { path: excel })).data;
    assert.deepEqual(analysis.analysis.languageColumns.map(item => `${item.letter}:${item.code}`), ['B:IT', 'C:EN', 'D:DE', 'E:FR']);
    assert.equal(analysis.sourceColumn.letter, 'B');
    assert.deepEqual(analysis.differences, { missingInExcel: [], extraInExcel: [] });
    assert.equal(analysis.brand.decision, 'use-selected', 'il profilo appena salvato è selezionato nel plugin');

    // 3-4. Selezione e abbinamento
    await env.connectPlugin(state);
    assert.equal((await env.call('bridge_status')).data.connected, true);
    assert.equal((await env.call('get_selection')).data.frames[0].textLayers.length, 3);
    const match = (await env.call('match_selection')).data;
    assert.deepEqual(match.summary, { layers: 3, exact: 2, similar: 0, ambiguous: 0, orphans: 1, multiLevel: 0, emptyLayersSkipped: 0, excluded: 0 });
    assert.deepEqual(match.orphans.map(item => item.key), ['legal']);
    // FR non ha traduzioni nelle righe usate dai frame: non serve generarla
    assert.deepEqual(match.languages.needed, ['IT', 'EN', 'DE']);
    assert.deepEqual(match.languages.notNeeded, ['FR']);
    assert.deepEqual(match.languages.coverage.DE, { filled: 1, of: 2, missingRows: [3] });
    const confirm = (await env.call('confirm_matches', { accept_similar: 'all' })).data;
    assert.equal(confirm.matched, 2);

    // 5. Generazione: prima conflitto, poi sostituzione
    // prima di esportare l'agente chiede le impostazioni: qui solo la section (IT, EN, DE non hanno paese)
    const settings = (await env.call('generate_exports')).data;
    assert.equal(settings.status, 'confirm-settings');
    assert.deepEqual(settings.questions.map(item => item.param), ['section_mode', 'page']);
    assert.equal(settings.questions[0].options.find(option => option.recommended).value, 'locale', 'consigliata quella del profilo');
    assert.equal(state.generated, undefined, 'nessuna generazione prima delle risposte');
    const conflict = (await env.call('generate_exports', { page: 'export', section_mode: 'locale' })).data;
    assert.equal(conflict.status, 'conflict');
    assert.deepEqual(conflict.existing, [{ name: 'Hero_EN', language: 'EN' }]);
    assert.equal(state.generated, undefined, 'nessuna generazione senza scelta');
    const done = (await env.call('generate_exports', { on_conflict: 'replace', page: 'export', section_mode: 'locale' })).data;
    assert.equal(done.status, 'done');
    assert.equal(done.fallbackCells, 1);
    assert.equal(state.generated.collisionMode, 'replace');
    assert.deepEqual(state.generated.confirmedReplacementIds, ['9:1']);
    assert.equal(state.generated.sectionMode, 'locale');
    assert.deepEqual(state.generated.naming, { template: '{Nome}-{Lingua}', start: 1, date: todayStamp(new Date(2026, 10, 9)), shortLanguages: [] });
    assert.equal(todayStamp(new Date(2026, 10, 9)), '261109');
    assert.deepEqual(state.generated.targets, ['IT', 'EN', 'DE']);
    assert.deepEqual(state.generated.rows.map(row => [row.key, row.translate]), [['headline', true], ['cta', true], ['legal', false]]);
    assert.deepEqual(state.generated.rows[1].values, { IT: 'Acquista ora', EN: 'Shop now' });
    assert.equal(state.generated.rows[0].values.DE, 'Entdecke die neue Kollektion');

    // 6. Excel aggiornato: la correzione DE in Figma finisce nella cella vuota, l'orfano in coda, l'originale resta intatto
    const written = (await env.call('write_updated_excel')).data;
    assert.equal(written.output, join(env.dir, 'cliente_updated.xlsx'));
    assert.deepEqual(written.written.map(item => [item.row, item.column, item.language, item.text, item.source]), [[3, 'D', 'DE', 'Jetzt kaufen', 'figma:Hero_IT']]);
    assert.deepEqual(written.addedRows, [], 'di base gli orfani non vengono aggiunti');
    assert.deepEqual(written.orphansNotAdded.map(item => item.key), ['legal']);
    assert.deepEqual([written.rows.kept, written.rows.removed, written.rows.onlyUsedRows], [2, 1, true]);
    assert.deepEqual(written.conflicts, []);
    assert.equal(await hash(excel), original);
    let cells = await readCells(written.output, 'Campagna AW26');
    assert.equal(cells.sheet.rowCount, 3, 'intestazione + solo le 2 righe usate dai frame');
    assert.equal(cells.text(3, 4), 'Jetzt kaufen');
    assert.equal(cells.text(4, 2), '', 'la riga non usata non c\'è più');

    // su richiesta: orfani in coda e/o tutte le righe del cliente
    const withOrphans = (await env.call('write_updated_excel', { add_orphans: true })).data;
    assert.deepEqual(withOrphans.addedRows, [{ row: 5, id: 'Hero_IT/legal' }]);
    assert.equal(withOrphans.orphansNotAdded, undefined);
    cells = await readCells(withOrphans.output, 'Campagna AW26');
    assert.equal(cells.text(4, 2), 'Termini applicabili');
    const everything = (await env.call('write_updated_excel', { only_used_rows: false })).data;
    assert.deepEqual([everything.rows.removed, everything.rows.onlyUsedRows], [0, false]);
    assert.equal((await readCells(everything.output, 'Campagna AW26')).sheet.rowCount, 4);
    cells = await readCells((await env.call('write_updated_excel')).data.output, 'Campagna AW26');

    // conflitto su cella piena: non toccata finché il designer non conferma
    state.manual = { cta: { DE: 'Jetzt kaufen' }, headline: { EN: 'Discover our new collection' } };
    state.exports = exportsFrom(state.generated, state.manual);
    const conflicted = (await env.call('write_updated_excel')).data;
    assert.deepEqual(conflicted.conflicts.map(item => [item.row, item.language, item.reason]), [[2, 'EN', 'cella-piena']]);
    cells = await readCells(conflicted.output, 'Campagna AW26');
    assert.equal(cells.text(2, 3), 'Discover the new collection');
    const forced = (await env.call('write_updated_excel', { overwrite: [{ row: 2, language: 'EN' }] })).data;
    assert.deepEqual(forced.conflicts, []);
    assert.equal((await readCells(forced.output, 'Campagna AW26')).text(2, 3), 'Discover our new collection');

    // 7. Traduzione AI, solo su richiesta e solo celle vuote
    const empty = (await env.call('list_empty_cells')).data;
    assert.deepEqual(empty.cells.map(cell => `${cell.row}/${cell.language}`), ['2/FR', '3/DE', '3/FR']);
    assert.deepEqual(empty.cells[0].glossary, [{ term: 'collezione', keep: false }]);
    assert.match((await env.call('save_ai_translations', { translations: [{ row: 2, language: 'EN', text: 'x' }] })).text, /non è vuota/);
    assert.match((await env.call('save_ai_translations', { translations: [{ row: 2, language: 'IT', text: 'x' }] })).text, /non traducibile/);
    assert.equal((await env.call('save_ai_translations', { translations: [{ row: 2, language: 'FR', text: 'Découvrez la nouvelle collection' }] })).data.saved, 1);
    assert.equal((await env.call('list_empty_cells')).data.count, 2);
    await env.call('generate_exports', { on_conflict: 'replace', page: 'export', section_mode: 'locale' }); // rigenera: le correzioni manuali vengono perse nel finto, come in un nuovo export
    state.manual = { cta: { DE: 'Jetzt kaufen' } };
    state.exports = exportsFrom(state.generated, state.manual);
    assert.deepEqual(state.generated.targets, ['IT', 'EN', 'DE', 'FR'], 'con una Traduzione AI anche FR diventa necessaria');
    assert.equal(state.generated.rows[0].values.FR, 'Découvrez la nouvelle collection');
    const withAi = (await env.call('write_updated_excel', { overwrite: [{ row: 2, language: 'EN' }] })).data;
    assert.ok(withAi.written.some(item => item.language === 'FR' && item.source === 'ai' && item.text === 'Découvrez la nouvelle collection'));
    cells = await readCells(withAi.output, 'Campagna AW26');
    assert.equal(cells.text(2, 5), 'Découvrez la nouvelle collection');
    assert.equal(await hash(excel), original);
  } finally { await env.close(); }
});

test('abbinamenti simili: confermati, ricordati nel profilo e riapplicati come esatti', async () => {
  const env = await setup();
  const state = { existing: [], exports: {} };
  try {
    const excel = await writeFixture(join(env.dir, 'c.xlsx'), [{
      name: 'S',
      rows: [['Italiano', 'English'], ['Scopri la nuova collezione 2026', 'Discover the new 2026 collection'], ['Acquista ora', 'Shop now'], ['Termini applicabili\nSconto 20%', 'Terms apply\nSave 20%']]
    }]);
    await env.call('save_brand_profile', { name: 'Acme', primaryLanguage: 'IT', languages: ['IT', 'EN'] });
    await env.call('analyze_client_excel', { path: excel });
    await env.connectPlugin(state);

    const first = (await env.call('match_selection')).data;
    assert.deepEqual([first.summary.exact, first.summary.similar, first.summary.orphans], [1, 1, 1]);
    assert.deepEqual(first.similar.map(item => [item.key, item.row]), [['headline', 2]]);
    assert.ok(first.similar.every(item => item.score >= 0.8 && item.score < 1));
    assert.equal(first.orphans[0].key, 'legal');

    const confirmed = (await env.call('confirm_matches', { accept_similar: [{ frame: 'Hero_IT', key: 'headline' }] })).data;
    assert.equal(confirmed.matched, 2);
    assert.equal(confirmed.rememberedInBrandProfile, 1);
    assert.deepEqual(confirmed.orphans.map(item => item.key), ['legal']);
    assert.equal((await env.call('get_brand_profile', { name: 'Acme' })).data.confirmedMatches.length, 1);

    const second = (await env.call('match_selection')).data;
    assert.deepEqual([second.summary.exact, second.summary.similar], [2, 0]);
    assert.deepEqual(second.exact.map(item => item.via), ['confirmed', 'text']);

    const assigned = (await env.call('confirm_matches', { assign: [{ frame: 'Hero_IT', key: 'legal', row: 4 }] })).data;
    assert.equal(assigned.matched, 3);
    assert.deepEqual(assigned.orphans, []);
  } finally { await env.close(); }
});

test('celle multi-livello: avviso e nessun abbinamento automatico', async () => {
  const env = await setup();
  try {
    const frame = { ...FRAME, textLayers: [
      { id: 'a', key: 'title', text: 'Titolo sopra', markup: 'Titolo sopra' },
      { id: 'b', key: 'sub', text: 'Sottotitolo sopra', markup: 'Sottotitolo sopra' }
    ] };
    const excel = await writeFixture(join(env.dir, 'c.xlsx'), [{ name: 'S', rows: [['Italiano', 'English'], ['Titolo sopra\nSottotitolo sopra', 'Title\nSubtitle']] }]);
    await env.connectPlugin({ existing: [], exports: {}, frame });
    await env.call('save_brand_profile', { name: 'Acme', primaryLanguage: 'IT' });
    await env.call('analyze_client_excel', { path: excel });
    const match = (await env.call('match_selection')).data;
    assert.equal(match.summary.multiLevel, 1);
    assert.equal(match.summary.exact, 0);
    assert.ok(match.warnings.some(warning => /Celle multi-livello/.test(warning)));
    assert.deepEqual(match.orphans.map(item => item.reason), ['multi-level', 'multi-level']);
    const generate = await env.call('generate_exports');
    assert.equal(generate.isError, true);
    assert.match(generate.text, /Nessun livello abbinato/);
  } finally { await env.close(); }
});

test('usa modello del nome, nome base e section compilati nel plugin, non i default del profilo', async () => {
  const env = await setup();
  const state = {
    existing: [], exports: {},
    ui: {
      naming: { template: '{Data}_{Nome}-{Lingua}-{Paese}', start: 3, date: '261109' },
      baseNames: { '1:1': 'Hero' }, sectionMode: 'base', targets: ['EN', 'DE', 'FR'], primary: 'EN'
    }
  };
  try {
    const excel = await writeFixture(join(env.dir, 'c.xlsx'), [{ name: 'S', rows: [['English', 'French', 'German'], ['Acquista ora', 'Commander', 'Bestellen']] }]);
    await env.call('save_brand_profile', { name: 'Borealis', primaryLanguage: 'EN', languages: ['EN', 'FR', 'DE'], naming: { template: '{Nome}' }, sections: 'none' });
    await env.call('analyze_client_excel', { path: excel });
    await env.connectPlugin(state);
    const frameWithCta = { ...FRAME, textLayers: [{ id: 't', key: 'cta', text: 'Acquista ora', markup: 'Acquista ora' }] };
    const original = FRAME.textLayers;
    FRAME.textLayers = frameWithCta.textLayers;
    try {
      await env.call('match_selection');
      const ask = (await env.call('generate_exports')).data;
      assert.equal(ask.status, 'confirm-settings');
      assert.equal(ask.questions[0].options.find(option => option.recommended).value, 'base', 'consigliata la section scelta nel plugin');
      const done = (await env.call('generate_exports', { page: 'export', section_mode: 'base' })).data;
      assert.equal(done.status, 'done');
      assert.deepEqual(state.generated.naming, { template: '{Data}_{Nome}-{Lingua}-{Paese}', start: 3, date: '261109', shortLanguages: [] });
      assert.deepEqual(state.generated.baseNames, { '1:1': 'Hero' });
      assert.equal(state.generated.sectionMode, 'base');
      assert.deepEqual(done.usedSettings, { source: 'plugin', nameTemplate: '{Data}_{Nome}-{Lingua}-{Paese}', languageSuffix: 'lang', baseNames: { '1:1': 'Hero' }, sectionMode: 'base', page: 'export', fitText: false });
      assert.equal(state.generated.pageMode, 'export');
      assert.equal(state.generated.fitText, false, 'Adattamento testo spento se né il plugin né l\'agente lo chiedono');
      state.ui.fitText = true;
      const fitted = (await env.call('generate_exports', { page: 'export', section_mode: 'base', on_conflict: 'version' })).data;
      assert.equal(state.generated.fitText, true, 'vale la casella "Adatta i testi lunghi" del plugin');
      assert.equal(fitted.usedSettings.fitText, true);
      await env.call('generate_exports', { page: 'export', section_mode: 'base', on_conflict: 'version', fit_text: false });
      assert.equal(state.generated.fitText, false, 'fit_text esplicito batte il plugin');
      delete state.ui.fitText;

      // section unica: senza nome lo chiede, ma se il designer l'ha già scritto nel plugin usa quello
      state.ui.pageMode = 'source';
      const askName = (await env.call('generate_exports', { section_mode: 'custom', on_conflict: 'version' })).data;
      assert.equal(askName.status, 'confirm-settings');
      assert.deepEqual(askName.questions.map(item => item.param), ['section_name', 'page']);
      assert.equal(askName.questions[1].options.find(option => option.recommended).value, 'source', 'consigliata la pagina scelta nel plugin');
      const custom = (await env.call('generate_exports', { section_mode: 'custom', section_name: ' Natale ', page: 'source', on_conflict: 'version' })).data;
      assert.equal(custom.status, 'done');
      assert.equal(state.generated.sectionMode, 'custom');
      assert.equal(state.generated.sectionName, 'Natale');
      assert.equal(state.generated.pageMode, 'source');
      assert.equal(custom.usedSettings.sectionName, 'Natale');
      state.ui.sectionMode = 'custom';
      state.ui.sectionName = 'Dal plugin';
      await env.call('generate_exports', { section_mode: 'custom', page: 'source', on_conflict: 'version' });
      assert.equal(state.generated.sectionName, 'Dal plugin');
      const pending = (await env.call('pending_profile_updates')).data;
      assert.ok(!JSON.stringify(pending).includes('custom'), 'la section unica vale per la campagna, non si propone al profilo');
      state.ui.sectionMode = 'base';
      delete state.ui.sectionName;
      delete state.ui.pageMode;

      // lingue del plugin diverse da quelle dell'Excel: nessuna generazione finché il designer non sceglie
      state.ui.targets = ['EN', 'DE'];
      state.generated = null;
      const askLanguages = (await env.call('generate_exports')).data;
      assert.equal(askLanguages.status, 'confirm-languages');
      assert.deepEqual(askLanguages.pluginLanguages, ['EN', 'DE']);
      assert.deepEqual(askLanguages.neededLanguages, ['EN', 'FR', 'DE']);
      assert.equal(state.generated, null, 'nessun export generato prima della risposta');
      const chosen = (await env.call('generate_exports', { languages: ['EN', 'DE'], page: 'export', section_mode: 'locale' })).data;
      assert.equal(chosen.status, 'done');
      assert.deepEqual(state.generated.targets, ['EN', 'DE']);
      assert.equal(state.generated.sectionMode, 'locale', 'un parametro esplicito vince sul plugin');
      state.ui.targets = ['EN', 'DE', 'FR'];

      state.ui = null; // plugin senza stato UI: si ripiega sul profilo brand
      const askFallback = (await env.call('generate_exports')).data;
      assert.equal(askFallback.questions[0].options.find(option => option.recommended).value, 'none', 'senza stato UI consigliata la section del profilo');
      const fallback = (await env.call('generate_exports', { page: 'export', section_mode: 'none' })).data;
      assert.equal(fallback.usedSettings.source, 'profilo brand');
      assert.equal(state.generated.naming.template, '{Nome}');
      assert.deepEqual(state.generated.baseNames, { '1:1': 'Hero' }, 'senza stato UI vale il nome base del frame');
      assert.equal(state.generated.sectionMode, 'none');
    } finally { FRAME.textLayers = original; }
  } finally { await env.close(); }
});

test('lingue: servono solo quelle con traduzioni nelle righe usate dai frame, non quelle di un disclaimer fuori selezione', async () => {
  const env = await setup();
  const state = { existing: [], exports: {} };
  try {
    const excel = await writeFixture(join(env.dir, 'c.xlsx'), [{
      name: 'S',
      rows: [
        ['English', 'French', 'German', 'FR-CH', 'Dutch'],
        ['Shop now', 'Commander', 'Bestellen', '', ''],
        ['Discover', '', 'Entdecken', '', ''],
        ['Disclaimer: offer valid in selected stores', 'Offre valable', 'Angebot gültig', 'Offre valable en Suisse', 'Aanbieding geldig']
      ]
    }]);
    await env.call('save_brand_profile', { name: 'Borealis', primaryLanguage: 'EN', languages: ['EN', 'FR', 'DE'] });
    await env.call('analyze_client_excel', { path: excel });
    await env.connectPlugin(state);
    const original = FRAME.textLayers;
    FRAME.textLayers = [
      { id: 'a', key: 'cta', text: 'Shop now', markup: 'Shop now' },
      { id: 'b', key: 'headline', text: 'Discover', markup: 'Discover' }
    ];
    try {
      const match = (await env.call('match_selection')).data;
      assert.equal(match.summary.exact, 2);
      assert.deepEqual(match.languages.needed, ['EN', 'FR', 'DE']);
      assert.deepEqual(match.languages.notNeeded, ['FR_CH', 'NL']);
      assert.deepEqual(match.languages.coverage.FR, { filled: 1, of: 2, missingRows: [3] });
      await env.call('generate_exports', { page: 'export', section_mode: 'none' });
      assert.deepEqual(state.generated.targets, ['EN', 'FR', 'DE'], 'il disclaimer non porta FR_CH e NL negli export');
      // il designer può comunque chiederle in modo esplicito
      await env.call('generate_exports', { languages: ['FR', 'NL'], page: 'export', section_mode: 'none' });
      assert.deepEqual(state.generated.targets, ['EN', 'FR', 'NL']);
    } finally { FRAME.textLayers = original; }
  } finally { await env.close(); }
});

test('livelli di contorno: l\'agente li propone, restano nel Profilo brand e non contano come orfani', async () => {
  const env = await setup();
  try {
    const frame = { ...FRAME, textLayers: [
      { id: 'a', key: 'cta', text: 'Acquista ora', markup: 'Acquista ora' },
      { id: 'b', key: 'To:', text: 'To:', markup: 'To:' },
      { id: 'c', key: 'Reply to:', text: 'Reply to:', markup: 'Reply to:' },
      { id: 'd', key: '29 June 2022 18.00', text: '29 June 2022 18.00', markup: '29 June 2022 18.00' }
    ] };
    const excel = await writeFixture(join(env.dir, 'c.xlsx'), [{ name: 'S', rows: [['English', 'French'], ['Acquista ora', 'Commander']] }]);
    await env.connectPlugin({ existing: [], exports: {}, frame });
    await env.call('save_brand_profile', { name: 'Borealis', primaryLanguage: 'EN', languages: ['EN', 'FR'] });
    await env.call('analyze_client_excel', { path: excel });

    const first = (await env.call('match_selection')).data;
    assert.deepEqual([first.summary.orphans, first.summary.excluded], [3, 0]);
    assert.match(first.orphansHint, /exclude_layers/);

    const added = (await env.call('exclude_layers', { add: ['To:', 'Reply to:', 're:^\\d{1,2} [a-z]+ \\d{4}'] })).data;
    assert.equal(added.ignoredLayers.length, 3);
    assert.equal((await env.call('generate_exports')).isError, true, 'dopo la modifica serve un nuovo abbinamento');
    assert.deepEqual((await env.call('get_brand_profile', { name: 'Borealis' })).data.ignoredLayers, added.ignoredLayers, 'persistite nel profilo');

    const second = (await env.call('match_selection')).data;
    assert.deepEqual([second.summary.exact, second.summary.orphans, second.summary.excluded], [1, 0, 3]);
    assert.deepEqual(second.excluded.map(item => item.key), ['To:', 'Reply to:', '29 June 2022 18.00']);
    assert.equal(second.orphansHint, undefined);

    // una sessione nuova con lo stesso Brand parte già con le esclusioni
    await env.call('get_brand_profile', { name: 'Borealis' });
    assert.equal((await env.call('match_selection')).data.summary.excluded, 3);

    const invalid = await env.call('exclude_layers', { add: ['re:('] });
    assert.equal(invalid.isError, true);
    assert.match(invalid.text, /Espressione regolare non valida/);
    const removed = (await env.call('exclude_layers', { add: ['to:'], remove: ['TO:', 'reply to:'] })).data;
    assert.deepEqual(removed.ignoredLayers, ['re:^\\d{1,2} [a-z]+ \\d{4}', 'to:'], 'rimozione senza distinzione di maiuscole, aggiunta in coda');
  } finally { await env.close(); }
});

test('l\'Excel originale non viene mai modificato, in nessun passo del dialogo né con percorsi di output ostili', async () => {
  const env = await setup();
  const state = { existing: [], exports: {}, manual: { cta: { DE: 'Jetzt kaufen' } } };
  const fingerprint = async path => { const info = await stat(path); return `${await hash(path)}|${info.size}|${info.mtimeMs}|${info.ino}`; };
  try {
    const excel = await writeFixture(join(env.dir, 'cliente.xlsx'), [{
      name: 'Campagna', rows: [
        ['ID', 'Italiano', 'English', 'Deutsch'],
        ['H1', 'Scopri la nuova collezione', 'Discover the new collection', ''],
        ['C1', 'Acquista ora', 'Shop now', ''],
        ['X1', 'Riga non usata', 'Unused', '']
      ]
    }]);
    const untouched = await fingerprint(excel);
    const stillUntouched = async step => assert.equal(await fingerprint(excel), untouched, `originale modificato dopo: ${step}`);
    const other = await writeFixture(join(env.dir, 'altro.xlsx'), [{ name: 'S', rows: [['x']] }]);
    const otherBefore = await fingerprint(other);

    await env.call('save_brand_profile', { name: 'Acme', primaryLanguage: 'IT', languages: ['IT', 'EN', 'DE'] });
    await env.call('analyze_client_excel', { path: excel }); await stillUntouched('analyze_client_excel');
    await env.connectPlugin(state);
    await env.call('match_selection'); await stillUntouched('match_selection');
    await env.call('confirm_matches', { accept_similar: 'all' }); await stillUntouched('confirm_matches');
    await env.call('generate_exports', { page: 'export', section_mode: 'none' }); await stillUntouched('generate_exports');
    await env.call('list_empty_cells'); await stillUntouched('list_empty_cells');
    await env.call('save_ai_translations', { translations: [{ row: 2, language: 'DE', text: 'Entdecke die neue Kollektion' }] });
    await stillUntouched('save_ai_translations');

    // tutte le varianti di scrittura valide producono copie, mai l'originale
    for (const args of [{}, { add_orphans: true }, { only_used_rows: false }, { only_used_rows: false, add_orphans: true }, { overwrite: [{ row: 2, language: 'DE' }] }]) {
      const written = await env.call('write_updated_excel', args);
      assert.equal(written.isError, false, written.text);
      assert.notEqual(written.data.output, excel);
      await stillUntouched(`write_updated_excel ${JSON.stringify(args)}`);
    }

    // percorsi di output che portano all'originale (o a un altro file): rifiutati, nessun file toccato
    await mkdir(join(env.dir, 'sub'));
    symlinkSync(excel, join(env.dir, 'link.xlsx'));
    linkSync(excel, join(env.dir, 'hard.xlsx'));
    const hostile = [excel, `${env.dir}/sub/../cliente.xlsx`, join(env.dir, 'link.xlsx'), join(env.dir, 'hard.xlsx'), join(env.dir, 'altro.xlsx'), join(env.dir, 'out.txt')];
    if (existsSync(join(env.dir, 'CLIENTE.xlsx'))) hostile.push(join(env.dir, 'CLIENTE.xlsx'));
    for (const output_path of hostile) {
      const refused = await env.call('write_updated_excel', { output_path });
      assert.equal(refused.isError, true, `doveva rifiutare ${output_path}`);
      assert.match(refused.text, /non può coincidere|esiste già|estensione/);
      await stillUntouched(`output_path ${output_path}`);
    }
    assert.equal(await fingerprint(other), otherBefore, 'un altro file esistente non viene sovrascritto');

    // un nome nuovo va bene, e si può rigenerare nella stessa sessione
    const mine = join(env.dir, 'consegna.xlsx');
    assert.equal((await env.call('write_updated_excel', { output_path: mine })).isError, false);
    assert.equal((await env.call('write_updated_excel', { output_path: mine })).isError, false);
    await stillUntouched('copia con nome personalizzato');
    assert.equal((await readdir(env.dir)).some(name => name.includes('.tmp-')), false, 'nessun file temporaneo rimasto');
  } finally { await env.close(); }
});

// ---------- PRD 0002: Profili brand come aiuto, non come vincolo ----------

const CTA_FRAME = { ...FRAME, textLayers: [
  { id: 'a', key: 'subject', text: 'Gear up for winter', markup: 'Gear up for winter' },
  { id: 'b', key: 'cta', text: 'Shop now', markup: 'Shop now' }
] };
const auroraRows = (sheet = 'Copy') => [{ name: sheet, rows: [
  ['ID', 'Field', 'EN', 'FR', 'DE'],
  ['001', 'Subject line', 'Gear up for winter', 'Équipez-vous', 'Rüste dich'],
  ['002', 'Preheader', 'Free shipping', 'Livraison offerte', 'Kostenloser Versand'],
  ['003', 'CTA', 'Shop now', 'Acheter', 'Jetzt kaufen'],
  ['004', 'Footer', 'Unsubscribe', 'Se désabonner', 'Abmelden']
] }];

test('senza Brand: flusso completo fino all\'Excel aggiornato, fatti imparati nella sessione, poi reference salvata e riconosciuta', async () => {
  const env = await setup();
  try {
    await env.connectPlugin({ existing: [], exports: {}, frame: { ...CTA_FRAME, textLayers: [...CTA_FRAME.textLayers, { id: 'c', key: 'To:', text: 'To:', markup: 'To:' }] } });
    const excel = await writeFixture(join(env.dir, 'Delta_AW26_final.xlsx'), auroraRows('Copy'));
    const analysis = (await env.call('analyze_client_excel', { path: excel })).data;
    assert.equal(analysis.brand.decision, 'no-brand');
    assert.equal(analysis.brand.recognition.outcome, 'none');
    assert.match(analysis.brand.next, /senza Brand/);

    const match = (await env.call('match_selection')).data;
    assert.deepEqual([match.sourceChoice.column, match.sourceChoice.language, match.sourceChoice.reason], ['C', 'EN', 'dati']);
    assert.equal(match.summary.exact, 2);
    const excluded = (await env.call('exclude_layers', { add: ['To:'] })).data;
    assert.equal(excluded.savedIn, 'sessione');
    assert.equal((await env.call('match_selection')).data.summary.excluded, 1, 'l\'esclusione vale per la sessione');
    const done = (await env.call('generate_exports', { page: 'export', section_mode: 'none' })).data;
    assert.equal(done.status, 'done');
    assert.equal(done.usedSettings.source, 'default');
    assert.equal((await env.call('write_updated_excel')).isError, false);
    const empty = (await env.call('list_empty_cells')).data;
    assert.match(empty.glossaryNote, /Nessun Brand/);

    const pending = (await env.call('pending_profile_updates')).data;
    assert.equal(pending.mode, 'create');
    assert.equal(pending.suggestedName, 'Delta AW26');
    assert.deepEqual(pending.includes.excelModel, { sheet: 'Copy', headers: 5, recurringLabels: 4 });
    assert.equal(pending.includes.ignoredLayers, 1);
    assert.deepEqual(env.archive.list(), [], 'senza il sì del designer non si salva nulla');

    const created = (await env.call('apply_profile_updates', { name: 'Delta' })).data;
    assert.equal(created.created, 'Delta');
    const saved = env.archive.get('Delta');
    assert.deepEqual(saved.ignoredLayers, ['To:']);
    assert.deepEqual(saved.excelModels[0].labels, ['Subject line', 'Preheader', 'CTA', 'Footer']);
    assert.ok(!JSON.stringify(saved.excelModels).includes('Gear up'), 'nessun testo del cliente nel Modello Excel');
    assert.ok(!JSON.stringify(saved.excelModels).includes('001'), 'nessun ID nel Modello Excel');
    assert.equal(env.archive.state.selected, 'Delta');

    // la volta dopo, a plugin senza selezione, lo stesso formato con foglio rinominato viene riconosciuto
    assert.equal((await env.call('clear_brand')).data.brand, null);
    assert.equal(env.archive.state.selected, null, 'deselezionato anche nel plugin');
    const next = (await env.call('analyze_client_excel', { path: await writeFixture(join(env.dir, 'delta2.xlsx'), auroraRows('Copy v2')) })).data;
    assert.equal(next.brand.decision, 'confirm-candidate');
    assert.equal(next.brand.recognition.candidates[0].name, 'Delta');
    assert.ok(next.brand.recognition.candidates[0].common.labels.includes('CTA'));
  } finally { await env.close(); }
});

test('Colonna sorgente dai dati: l\'Excel vince sulla lingua principale del profilo, con avviso', async () => {
  const env = await setup();
  try {
    await env.connectPlugin({ existing: [], exports: {}, frame: { ...FRAME, textLayers: [{ id: 'a', key: 'cta', text: 'Jetzt kaufen', markup: 'Jetzt kaufen' }] } });
    await env.call('save_brand_profile', { name: 'Acme', primaryLanguage: 'EN', languages: ['EN', 'DE'] });
    const excel = await writeFixture(join(env.dir, 'c.xlsx'), [{ name: 'S', rows: [['EN', 'DE', 'PT-BR'], ['Shop now', 'Jetzt kaufen', 'Compre agora']] }]);
    const analysis = (await env.call('analyze_client_excel', { path: excel })).data;
    assert.deepEqual(analysis.profileDifferences, ['nuova lingua PT_BR']);
    const match = (await env.call('match_selection')).data;
    assert.deepEqual([match.sourceChoice.column, match.sourceChoice.language, match.sourceChoice.differsFromProfile], ['B', 'DE', true]);
    assert.ok(match.warnings.some(item => /diversa dalla lingua principale del profilo \(EN\)/.test(item)));
    assert.equal(match.summary.exact, 1);
    await env.call('generate_exports', { language_suffix: 'lang', page: 'export', section_mode: 'none' });
    const pending = (await env.call('pending_profile_updates')).data;
    assert.equal(pending.mode, 'update');
    assert.deepEqual(pending.changes.newLanguages, ['PT_BR']);
    assert.equal(env.archive.get('Acme').languages.includes('PT_BR'), false, 'il profilo non cambia senza un sì');
  } finally { await env.close(); }
});

test('riconoscimento: candidato chiaro, candidati vicini, discrepanza con il profilo selezionato nel plugin', async () => {
  const model = (sheet, labels) => ({ sheet, headerRow: 1, headers: [{ column: 1, header: 'Field' }, { column: 2, header: 'EN', code: 'EN' }], labels });
  const bases = [
    { version: 2, name: 'Aurora', primaryLanguage: 'EN', languages: ['EN', 'FR', 'DE'], excelModels: [model('Copy', ['Subject line', 'Preheader', 'CTA', 'Footer'])] },
    { version: 2, name: 'Borealis', primaryLanguage: 'EN', languages: ['EN'], excelModels: [model('Borealis', ['Headline', 'Body', 'Button', 'Legal'])] }
  ];
  const env = await setup({ bases });
  try {
    await env.connectPlugin({ existing: [], exports: {}, frame: CTA_FRAME });
    const aurora = await writeFixture(join(env.dir, 'col.xlsx'), [{ name: 'Copy', rows: [['Field', 'EN'], ['Subject line', 'Gear up for winter'], ['Preheader', 'x'], ['CTA', 'Shop now'], ['Footer', 'y']] }]);
    const clear = (await env.call('analyze_client_excel', { path: aurora })).data;
    assert.equal(clear.brand.decision, 'confirm-candidate');
    assert.deepEqual(clear.brand.recognition.candidates.map(item => [item.name, item.origin]), [['Aurora', 'base']]);
    assert.equal(clear.brand.sessionBrand, null, 'il server propone, non sceglie');

    // co-branded: etichette di entrambi → due candidati vicini
    const mixed = await writeFixture(join(env.dir, 'mix.xlsx'), [{ name: 'Mix', rows: [['Field', 'EN'], ['Subject line', 'a'], ['CTA', 'b'], ['Headline', 'c'], ['Button', 'd']] }]);
    const ambiguous = (await env.call('analyze_client_excel', { path: mixed })).data;
    assert.equal(ambiguous.brand.decision, 'choose-candidate');
    assert.deepEqual(ambiguous.brand.recognition.candidates.map(item => item.name).sort(), ['Aurora', 'Borealis']);

    // nel plugin è selezionato Borealis ma l'Excel è Aurora: nessuna scelta automatica
    env.archive.select('Borealis');
    const discrepancy = (await env.call('analyze_client_excel', { path: aurora })).data;
    assert.equal(discrepancy.brand.decision, 'discrepancy');
    assert.equal(discrepancy.brand.selectedInPlugin, 'Borealis');
    assert.equal(discrepancy.brand.sessionBrand, null);
    assert.match(discrepancy.brand.next, /Borealis.*Aurora.*chiedi/);

    // il designer sceglie Aurora: diventa il Brand della sessione e del plugin
    const chosen = (await env.call('get_brand_profile', { name: 'Aurora' })).data;
    assert.equal(chosen.origin, 'base');
    assert.equal(env.archive.state.selected, 'Aurora');
    const again = (await env.call('analyze_client_excel', { path: aurora })).data;
    assert.equal(again.brand.decision, 'use-selected');
  } finally { await env.close(); }
});

test('Profilo di base: fatti imparati e novità confermate diventano Aggiunte personali, il base resta intatto', async () => {
  const bases = [{ version: 2, name: 'Aurora', primaryLanguage: 'EN', languages: ['EN', 'FR', 'DE'], naming: { template: '{Nome}', start: 1 } }];
  const env = await setup({ bases });
  try {
    await env.connectPlugin({ existing: [], exports: {}, frame: { ...CTA_FRAME, textLayers: [...CTA_FRAME.textLayers, { id: 'f', key: 'legal', text: 'Legal footer', markup: 'Legal footer' }] },
      ui: { naming: { template: '{Nome}_{Lingua}', start: 1, date: '261109' }, baseNames: {}, sectionMode: 'none', targets: [], primary: 'EN' } });
    await env.call('get_brand_profile', { name: 'Aurora' });
    const excel = await writeFixture(join(env.dir, 'c.xlsx'), [{ name: 'Copy', rows: [['Field', 'EN', 'PT-BR'], ['Subject line', 'Gear up for winter', 'Prepare-se'], ['CTA', 'Shop now', 'Compre']] }]);
    await env.call('analyze_client_excel', { path: excel });
    await env.call('match_selection');
    assert.equal((await env.call('exclude_layers', { add: ['Legal footer'] })).data.savedIn, 'profilo brand');
    assert.deepEqual(env.archive.additions('Aurora').ignoredLayers, ['Legal footer'], 'fatto imparato salvato subito come aggiunta');
    await env.call('match_selection');
    const done = (await env.call('generate_exports', { languages: ['PT_BR'], language_suffix: 'lang', page: 'export', section_mode: 'none' })).data;
    assert.match(done.profileSuggestion, /nome di output \{Nome\}_\{Lingua\}/);

    const pending = (await env.call('pending_profile_updates')).data;
    assert.deepEqual([pending.mode, pending.origin, pending.changes.excelModel], ['update', 'base', 'nuovo']);
    assert.deepEqual(pending.changes.newLanguages, ['PT_BR']);
    const applied = (await env.call('apply_profile_updates', { settings: true })).data;
    assert.equal(applied.savedAs, 'Aggiunte personali');
    const effective = env.archive.get('Aurora');
    assert.deepEqual(effective.languages, ['EN', 'FR', 'DE', 'PT_BR']);
    assert.equal(effective.naming.template, '{Nome}_{Lingua}');
    assert.equal(effective.excelModels.length, 1);
    assert.equal(env.archive.base('Aurora').languages.length, 3, 'il Profilo di base non cambia');
  } finally { await env.close(); }
});

test('export e import via agente passano dal plugin: le novità su un Profilo di base diventano Aggiunte personali', async () => {
  const bases = [{ version: 2, name: 'Aurora', revision: 3, primaryLanguage: 'EN', languages: ['EN', 'FR'] }];
  const env = await setup({ bases });
  try {
    await env.call('save_brand_profile', { name: 'Aurora', languages: ['EN', 'FR', 'PT_BR'] });
    const path = join(env.dir, 'aurora.brand.json');
    const exported = (await env.call('export_brand_profile', { name: 'Aurora', path })).data;
    assert.deepEqual(exported.origin, { base: 'Aurora', revision: 3 });
    const file = JSON.parse(await readFile(path, 'utf8'));
    assert.deepEqual(file.profile.languages, ['EN', 'FR', 'PT_BR'], 'il file contiene il profilo completo');
    assert.equal((await env.call('export_brand_profile', { name: 'Aurora', path })).isError, false, 'un profilo esportato si può riesportare');
    // Mai sopra un file qualunque, né con un'estensione diversa o in una cartella che non c'è.
    const { writeFile: write } = await import('node:fs/promises');
    const other = join(env.dir, 'impostazioni.brand.json');
    await write(other, '{"theme":"dark"}');
    assert.match((await env.call('export_brand_profile', { name: 'Aurora', path: other })).text, /non è un profilo esportato/);
    assert.equal(await readFile(other, 'utf8'), '{"theme":"dark"}');
    assert.match((await env.call('export_brand_profile', { name: 'Aurora', path: join(env.dir, 'settings.json') })).text, /finire con \.brand\.json/);
    assert.match((await env.call('export_brand_profile', { name: 'Aurora', path: join(env.dir, 'manca', 'p.brand.json') })).text, /Cartella di destinazione non trovata/);

    // un collega con solo il Profilo di base importa il file
    env.archive.clearAdditions('Aurora');
    const imported = (await env.call('import_brand_profile', { path })).data;
    assert.deepEqual([imported.status, imported.as, imported.changes], ['imported', 'additions', 1]);
    assert.deepEqual(env.archive.additions('Aurora').languages, ['PT_BR']);

    // con aggiunte già presenti chiede unisci/sostituisci
    await env.call('save_brand_profile', { name: 'Aurora', languages: ['EN', 'FR', 'PT_BR', 'IT'] });
    const choose = (await env.call('import_brand_profile', { path })).data;
    assert.deepEqual([choose.status, choose.choices], ['choose', ['merge', 'replace']]);
    assert.equal((await env.call('import_brand_profile', { path, mode: 'merge' })).data.status, 'imported');
    assert.deepEqual(env.archive.get('Aurora').languages, ['EN', 'FR', 'PT_BR', 'IT']);

    // un vecchio file versione 1 della cartella dei profili si importa come Profilo personale
    const legacy = join(env.dir, 'acme.json');
    await (await import('node:fs/promises')).writeFile(legacy, JSON.stringify({ version: 1, name: 'Acme', primaryLanguage: 'IT', languages: ['IT'], naming: { template: '{Nome}', start: 1 }, sections: 'none', glossary: [], confirmedMatches: [] }));
    const fromLegacy = (await env.call('import_brand_profile', { path: legacy })).data;
    assert.deepEqual([fromLegacy.status, fromLegacy.as], ['imported', 'personal']);
    assert.equal((await env.call('import_brand_profile', { path: legacy })).data.status, 'choose');
    assert.equal((await env.call('import_brand_profile', { path: legacy, rename: 'Acme 2' })).data.name, 'Acme 2');
    const broken = join(env.dir, 'broken.json');
    await (await import('node:fs/promises')).writeFile(broken, JSON.stringify({ format: 'figma-auto-fill-brand-profile', version: 9, profile: {} }));
    assert.match((await env.call('import_brand_profile', { path: broken })).text, /Versione del profilo non supportata/);
  } finally { await env.close(); }
});

test('Excel d\'agenzia Aurora: riconosciuto, e la mappatura IE/FI/NL/BE EN/AT viene dal Modello Excel del profilo', async () => {
  const aurora = JSON.parse(await readFile(new URL('./fixtures/base-profiles/aurora.json', import.meta.url), 'utf8'));
  const env = await setup({ bases: [aurora] });
  try {
    await env.connectPlugin({ existing: [], exports: {}, frame: { ...FRAME, textLayers: [
      { id: 'a', key: 'headline', text: 'Built for the cold', markup: 'Built for the cold' },
      { id: 'b', key: 'cta', text: 'Shop now', markup: 'Shop now' }
    ] } });
    const header = ['English', 'Context', 'Character Limit', 'IE', 'FI', 'NL', 'BE EN', 'French', 'BE FR', 'German', 'AT', 'Spanish', 'Italian'];
    const row = (context, en) => [en, context, '', en, en, en, en, `${en} (fr)`, `${en} (fr-be)`, `${en} (de)`, `${en} (at)`, `${en} (es)`, `${en} (it)`];
    const excel = await writeFixture(join(env.dir, 'agenzia-aurora-euuk.xlsx'), [{ name: 'EMAIL', rows: [header,
      row('Subject Line Option 1 Launch', 'Winter is here'), row('Pre Header Option 1 Launch', 'Free shipping'), row('BLOCK ONE', ''),
      row('Headline Launch', 'Built for the cold'), row('Body Copy Launch', 'Stay warm'), row('CTA Launch', 'Shop now'), row('Link Launch', 'https://x')
    ] }]);
    const analysis = (await env.call('analyze_client_excel', { path: excel })).data;
    // l'analisi automatica sbaglia (IE e FI come lingue, AT non riconosciuto)…
    assert.ok(analysis.analysis.languageColumns.some(item => item.header === 'FI' && item.code === 'FI'));
    assert.equal(analysis.brand.decision, 'confirm-candidate');
    assert.equal(analysis.brand.recognition.candidates[0].name, 'Aurora');

    // …il designer conferma Aurora e il profilo corregge la mappatura
    const brand = (await env.call('get_brand_profile', { name: 'Aurora' })).data;
    const changes = Object.fromEntries(brand.excelMapping.changes.map(item => [item.header, item.code]));
    assert.deepEqual(changes, { English: 'EN_GB', IE: 'EN_IE', FI: 'EN_FI', NL: 'EN_NL', 'BE EN': 'EN_BE', French: 'FR_FR', 'BE FR': 'FR_BE', German: 'DE_DE', AT: 'DE_AT', Spanish: 'ES_ES', Italian: 'IT_IT' });

    const match = (await env.call('match_selection')).data;
    assert.deepEqual([match.sourceChoice.column, match.sourceChoice.language], ['A', 'EN_GB']);
    assert.deepEqual(match.columns.languages, {
      EN_GB: 'A', EN_IE: 'D', EN_FI: 'E', EN_NL: 'F', EN_BE: 'G', FR_FR: 'H', FR_BE: 'I', DE_DE: 'J', DE_AT: 'K', ES_ES: 'L', IT_IT: 'M'
    });
    assert.ok(match.profileMapping.changes.length > 0);
    assert.equal(match.summary.exact, 2);
    // con una mappatura esplicita del designer vale la sua
    const manual = (await env.call('match_selection', { languages: [{ column: 'A', code: 'EN' }, { column: 'H', code: 'FR' }] })).data;
    assert.deepEqual(manual.columns.languages, { EN: 'A', FR: 'H' });
    assert.equal(manual.profileMapping, undefined);
    await env.call('match_selection');
    await env.call('generate_exports', { languages: ['FR_BE', 'DE_AT'], language_suffix: 'lang-country', page: 'export', section_mode: 'none' });
    // FR_BE e DE_AT sono varianti di lingue che Aurora ha già: nessuna "lingua nuova" da ricordare
    assert.deepEqual((await env.call('pending_profile_updates')).data.changes?.newLanguages ?? [], []);
  } finally { await env.close(); }
});

test('prima di esportare chiede suffisso e section; con Lang il paese resta solo se la lingua ha più varianti', async () => {
  const env = await setup();
  const state = { existing: [], exports: {} };
  try {
    const excel = await writeFixture(join(env.dir, 'c.xlsx'), [{ name: 'S', rows: [['EN-GB', 'FR-FR', 'DE-DE', 'DE-AT'], ['Shop now', 'Commander', 'Bestellen', 'Bestellen jetzt']] }]);
    await env.call('analyze_client_excel', { path: excel });
    await env.connectPlugin(state);
    const original = FRAME.textLayers;
    FRAME.textLayers = [{ id: 'a', key: 'cta', text: 'Shop now', markup: 'Shop now' }];
    try {
      await env.call('match_selection');
      const ask = (await env.call('generate_exports')).data;
      assert.equal(ask.status, 'confirm-settings');
      assert.equal(state.generated, undefined, 'nessun export prima delle risposte');
      const [suffix, sections] = ask.questions;
      assert.equal(suffix.param, 'language_suffix');
      assert.deepEqual(suffix.options.map(option => option.example), [
        ['Hero_EN', 'Hero_FR', 'Hero_DE_DE', 'Hero_DE_AT'],
        ['Hero_EN_GB', 'Hero_FR_FR', 'Hero_DE_DE', 'Hero_DE_AT']
      ]);
      assert.match(suffix.options[0].note, /DE_DE, DE_AT restano con il paese/);
      assert.deepEqual(sections.options.map(option => [option.label, option.value]), [
        ['Sì, divise per country', 'locale'], ['Sì, divise per lang', 'base'],
        ['Sì, una sola section con nome personalizzato', 'custom'], ['No', 'none']
      ]);
      const pageQuestion = ask.questions.find(item => item.param === 'page');
      assert.deepEqual(pageQuestion.options.map(option => option.value), ['export', 'source']);
      assert.equal(pageQuestion.options.find(option => option.recommended).value, 'export');
      assert.deepEqual(sections.options[1].example, ['en/', 'fr/', 'de/']);

      const done = (await env.call('generate_exports', { language_suffix: 'lang', page: 'export', section_mode: 'base' })).data;
      assert.equal(done.status, 'done');
      assert.deepEqual(state.generated.naming.shortLanguages, ['EN_GB', 'FR_FR']);
      assert.equal(state.generated.sectionMode, 'base');
      await env.call('generate_exports', { language_suffix: 'lang-country', page: 'export', section_mode: 'none', on_conflict: 'version' });
      assert.deepEqual(state.generated.naming.shortLanguages, []);
    } finally { FRAME.textLayers = original; }
  } finally { await env.close(); }
});

test('frame senza testi: l\'agente chiede quali asset copiare in ogni lingua, di base nessuno', async () => {
  const env = await setup();
  const banner = { ...FRAME, id: '1:9', name: 'Banner', label: 'Banner', baseName: 'Banner', textLayers: [] };
  const state = { existing: [], exports: {}, frame: banner,
    ui: { naming: { template: '{Nome}', start: 1, date: '' }, baseNames: {}, sectionMode: 'none', targets: ['IT', 'EN'], primary: 'IT', translateTextless: ['1:9'] } };
  try {
    await env.connectPlugin(state);
    const path = await writeFixture(join(env.dir, 'img.xlsx'), [{ name: 'Copy', rows: [['Italiano', 'English'], ['Acquista ora', 'Shop now']] }]);
    await env.call('analyze_client_excel', { path });
    const selection = (await env.call('get_selection')).data;
    assert.equal(selection.frames[0].textless, true);
    await env.call('match_selection');
    // senza testi non c'è una Colonna sorgente dai dati: le lingue si passano esplicitamente
    const askLanguages = (await env.call('generate_exports', { page: 'export', section_mode: 'none' })).data;
    assert.equal(askLanguages.status, 'confirm-languages', 'solo immagini: le lingue le sceglie il designer');
    assert.deepEqual(askLanguages.pluginLanguages, ['IT', 'EN']);
    const settings = { languages: ['IT'], page: 'export', section_mode: 'none' };
    const ask = (await env.call('generate_exports', settings)).data;
    assert.equal(ask.status, 'confirm-settings');
    const question = ask.questions.find(item => item.param === 'translate_textless');
    assert.equal(question.multiSelect, true);
    assert.deepEqual(question.options.map(option => [option.value, option.recommended]), [[['Banner'], true], [[], undefined]], 'consigliato quello attivo nel plugin, più "Nessuno"');
    assert.equal(state.generated, undefined, 'nessun export prima della risposta');

    const none = await env.call('generate_exports', { ...settings, translate_textless: [] });
    assert.equal(none.isError, true, 'solo asset senza testi e nessuno scelto: nulla da esportare');
    assert.equal((await env.call('generate_exports', { ...settings, translate_textless: ['Logo'] })).isError, true);

    const done = (await env.call('generate_exports', { ...settings, translate_textless: ['Banner'] })).data;
    assert.equal(done.status, 'done');
    assert.deepEqual(state.generated.translateTextless, ['1:9']);
    assert.deepEqual(state.generated.rows, []);
    assert.deepEqual(done.usedSettings.textlessCopied, ['Banner']);
  } finally { await env.close(); }
});

test('stessa CTA in due righe con traduzioni diverse: ambiguo, generazione bloccata finché il designer non sceglie', async () => {
  const env = await setup();
  try {
    await env.connectPlugin({ existing: [], exports: {}, ui: { naming: { template: '{Nome}', start: 1, date: '' }, baseNames: {}, sectionMode: 'none', targets: ['EN'], primary: 'IT' } });
    const path = await writeFixture(join(env.dir, 'cta.xlsx'), [{ name: 'Copy', rows: [
      ['ID', 'Italiano', 'English'],
      ['H1', 'Scopri la nuova collezione', 'Discover the new collection'],
      ['C1', 'Acquista ora', 'Shop now'],
      ['C2', 'Acquista ora', 'Buy now']
    ] }]);
    await env.call('analyze_client_excel', { path });
    const match = (await env.call('match_selection')).data;
    assert.equal(match.summary.ambiguous, 1);
    assert.deepEqual(match.ambiguous.map(item => [item.key, item.options.map(option => [option.row, option.id, option.translations.EN])]),
      [['cta', [[3, 'C1', 'Shop now'], [4, 'C2', 'Buy now']]]]);
    assert.ok(!match.exact.some(item => item.key === 'cta'));

    const blocked = await env.call('generate_exports', { language_suffix: 'lang', page: 'export', section_mode: 'none' });
    assert.equal(blocked.isError, true);
    assert.match(blocked.text, /ambigui.*Hero_IT \/ cta → righe 3, 4/);

    const confirmed = (await env.call('confirm_matches', { assign: [{ frame: 'Hero_IT', key: 'cta', row: 4 }] })).data;
    assert.equal(confirmed.ambiguous, undefined);
    const done = (await env.call('generate_exports', { language_suffix: 'lang', page: 'export', section_mode: 'none' })).data;
    assert.equal(done.status, 'done');
    const sent = (await env.connectPlugin()).calls.find(call => call.command === 'generate').payload;
    assert.equal(sent.rows.find(row => row.key === 'cta').values.EN, 'Buy now');
  } finally { await env.close(); }
});
