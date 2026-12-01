import {
  DEFAULT_NAMING, escapeMarkup, frameLabels, namingErrors, normalizeLanguage, outputName, outputGroupNames,
  parseMarkup, resolveValue, stripLanguageSuffix, uniqueKeys, validateRows,
  type ExportPageMode, type ExportSectionMode, type FrameInfo, type MarkedSegment, type NameContext, type NamingOptions, type TranslationRow
} from './core';
import { DEFAULT_LANGUAGE_SETTINGS, readLanguageSettings, type LanguageSettings } from './language-catalog';
import type { AgentCommandMessage } from './agent-protocol';
import { Archive, readArchiveState, runProfileAction, validateProfile, type BrandProfile, type ProfileAction, type ProfilesState } from './profiles';

// Profili di base curati dall'amministratore: la build li legge da brand-profiles/ e li inietta qui (ADR 0002).
declare const __BASE_PROFILES__: unknown[] | undefined;

type GenerateRequest = {
  kind: 'generate';
  frameIds: string[];
  rows: TranslationRow[];
  targets: string[];
  primary: string;
  baseNames: Record<string, string>;
  naming?: NamingOptions;
  sectionMode?: ExportSectionMode;
  // Nome della section unica quando sectionMode è 'custom'.
  sectionName?: string;
  pageMode?: ExportPageMode;
  // Frame senza livelli di testo (asset solo immagine) da copiare comunque in ogni lingua; gli altri senza testo si saltano.
  // Assente (client precedenti) = si copiano tutti, come prima.
  translateTextless?: string[];
  collisionMode: 'replace' | 'version';
  confirmedReplacementIds: string[];
};
type InspectRequest = {
  kind: 'inspect'; frameIds: string[]; targets: string[]; primary: string;
  baseNames: Record<string, string>; naming?: NamingOptions; pageMode?: ExportPageMode; translateTextless?: string[];
};
type SaveLanguageSettingsRequest = { kind: 'save-language-settings'; settings: LanguageSettings };
type ReadLocalsRequest = { kind: 'read-locals'; frameIds: string[] };
type ProfilesRequest = { kind: 'profiles'; requestId: string; request: ProfileAction };
type Replacement = { id: string; name: string; language: string; master: string; frameId: string; role: 'master' | 'locale' };
type PreparedUpdate = {
  text: string;
  baseFont: FontName;
  segments: Array<{ range: MarkedSegment; font: FontName }>;
};

figma.showUI(__html__, { width: 980, height: 780, themeColors: true });

const DATA = { role: 'autoFillRole', group: 'autoFillGroup', language: 'autoFillLanguage', primary: 'autoFillPrimary', source: 'autoFillSourceId', textSource: 'autoFillTextSourceId', sectionMode: 'autoFillSectionMode', sectionName: 'autoFillSectionName', baseName: 'autoFillBaseName' } as const;
const LANGUAGE_SETTINGS_KEY = 'autoFillLanguageSettingsV1';
// Fill delle section create dal plugin: il classico grigio scuro #444444.
const SECTION_FILL: SolidPaint = { type: 'SOLID', color: { r: 0x44 / 255, g: 0x44 / 255, b: 0x44 / 255 } };
const PROFILES_KEY = 'autoFillProfilesV1';
const BASE_PROFILES: BrandProfile[] = (typeof __BASE_PROFILES__ === 'undefined' ? [] : __BASE_PROFILES__).flatMap(item => {
  try { return [validateProfile(item)]; } catch { return []; }
});
let archive: Archive | null = null;
let profileNotices: string[] = [];
let profilesWrite = Promise.resolve();
let settingsWrite = Promise.resolve();
let generationInProgress = false;
let selectionRevision = 0;

function managedRole(frame: FrameNode): 'master' | 'locale' | undefined {
  const role = frame.getPluginData(DATA.role);
  return role === 'master' || role === 'locale' ? role : undefined;
}

function groupId(frame: FrameNode): string {
  return frame.getPluginData(DATA.group);
}

function tagFrame(frame: FrameNode, role: 'master' | 'locale', group: string, language: string, primary: string, sourceId: string, baseName: string): void {
  frame.setPluginData(DATA.role, role);
  frame.setPluginData(DATA.group, group);
  frame.setPluginData(DATA.language, language);
  frame.setPluginData(DATA.primary, primary);
  frame.setPluginData(DATA.source, sourceId);
  frame.setPluginData(DATA.baseName, baseName);
}

// Il nome di un export è il modello applicato al nome base: ripartire dal nome del frame (Hero_en_1) rifarebbe
// il modello sopra il modello (Hero_en_1_en_1) e non darebbe mai la collisione che porta a _v2.
// Per questo l'export ricorda il nome base con cui è nato.
function nameBase(name: string): string {
  return stripLanguageSuffix(name.trim());
}

function exportBaseName(frame: FrameNode): string {
  return frame.getPluginData(DATA.baseName) || nameBase(frame.name).replace(/_v\d+$/, '');
}

// Export creati prima che il plugin salvasse il nome base: lo si ricava dal frame sorgente, se c'è ancora.
async function legacyExportBaseName(frame: FrameNode): Promise<string | null> {
  const sourceId = frame.getPluginData(DATA.source);
  if (!sourceId || sourceId === frame.id) return null;
  const source = await figma.getNodeByIdAsync(sourceId);
  if (!source || source.type !== 'FRAME' || source.removed) return null;
  return (managedRole(source) ? exportBaseName(source) : nameBase(source.name)) || null;
}

function textNodes(frame: FrameNode): TextNode[] {
  return frame.findAll(node => node.type === 'TEXT') as TextNode[];
}

function isShown(node: SceneNode, root: FrameNode): boolean {
  for (let current: BaseNode | null = node; current && current !== root; current = current.parent) {
    if ('visible' in current && current.visible === false) return false;
  }
  return true;
}

// Visible text layers with their row key; hidden layers (or layers inside a
// hidden parent) are left out of the translation sheet and never rewritten.
function keyedTextNodes(frame: FrameNode): { nodes: Array<{ node: TextNode; key: string }>; hidden: number; duplicates: Array<{ name: string; keys: string[] }> } {
  const all = textNodes(frame);
  const shown = all.filter(node => isShown(node, frame));
  const { keys, duplicates } = uniqueKeys(shown.map(node => node.name));
  return { nodes: shown.map((node, index) => ({ node, key: keys[index] })), hidden: all.length - shown.length, duplicates };
}

function tagTextSources(originals: TextNode[], copies: TextNode[], frameName: string): void {
  if (originals.length !== copies.length) throw new Error(`${frameName}: struttura del clone diversa dal modello`);
  originals.forEach((original, index) => {
    copies[index].setPluginData(DATA.textSource, original.getPluginData(DATA.textSource) || original.id);
    copies[index].autoRename = false;
  });
}

function styleFlags(segment: { fontName: FontName; fontWeight: number; textDecoration: TextDecoration }): { b: boolean; i: boolean; u: boolean; s: boolean } {
  return {
    b: segment.fontWeight >= 600 || /bold|heavy|black|demi/i.test(segment.fontName.style),
    i: /italic|oblique/i.test(segment.fontName.style),
    u: segment.textDecoration === 'UNDERLINE',
    s: segment.textDecoration === 'STRIKETHROUGH'
  };
}

function sourceMarkup(node: TextNode): string {
  if (!node.characters) return '';
  const styled = node.getStyledTextSegments(['fontName', 'fontWeight', 'textDecoration']);
  const allBold = styled.every(segment => styleFlags(segment).b);
  const allItalic = styled.every(segment => styleFlags(segment).i);
  let result = '';
  for (const segment of styled) {
    const flags = styleFlags(segment);
    const tags = [
      ...(flags.b && !allBold ? ['b'] : []),
      ...(flags.i && !allItalic ? ['i'] : []),
      ...(flags.u ? ['u'] : []),
      ...(flags.s ? ['s'] : [])
    ];
    result += tags.map(tag => `<${tag}>`).join('');
    result += escapeMarkup(segment.characters);
    result += tags.reverse().map(tag => `</${tag}>`).join('');
  }
  return result;
}

function selectedFrames(): FrameNode[] {
  const byId = new Map<string, FrameNode>();
  const collect = (node: SceneNode): void => {
    if (node.type === 'FRAME') {
      byId.set(node.id, node);
      return;
    }
    if (node.type === 'SECTION' || node.type === 'GROUP') {
      for (const child of node.children) collect(child);
    }
  };
  for (const node of figma.currentPage.selection) {
    if (node.type === 'FRAME' || node.type === 'SECTION') collect(node);
  }
  const frames = [...byId.values()];
  const boxes = new Map(frames.map(frame => [frame.id, canvasBox(frame)]));
  const path = (node: FrameNode): number[] => {
    const indices: number[] = [];
    let current: SceneNode = node;
    while (current.parent && 'children' in current.parent) {
      const parent = current.parent;
      indices.unshift(parent.children.findIndex(child => child.id === current.id));
      if (parent.type === 'PAGE') break;
      current = parent as SceneNode;
    }
    return indices;
  };
  const paths = new Map(frames.map(frame => [frame.id, path(frame)]));
  const byLayers = (a: FrameNode, b: FrameNode): number => {
    const left = paths.get(a.id)!;
    const right = paths.get(b.id)!;
    for (let index = 0; index < Math.min(left.length, right.length); index++) {
      if (left[index] !== right[index]) return right[index] - left[index];
    }
    return right.length - left.length;
  };
  // Ordine del canvas: righe dall'alto in basso (una y negativa sta sopra una positiva), ogni riga da sinistra a destra.
  // Frame affiancati ma non allineati in alto (banner di altezze diverse allineati in basso o al centro) stanno nella
  // stessa riga se si sovrappongono in verticale; a parità di posizione vale l'ordine dei layer.
  const byTop = frames.sort((a, b) => boxes.get(a.id)!.y - boxes.get(b.id)!.y || boxes.get(a.id)!.x - boxes.get(b.id)!.x || byLayers(a, b));
  const rows: FrameNode[][] = [];
  let rowBottom = -Infinity;
  for (const frame of byTop) {
    const box = boxes.get(frame.id)!;
    if (rows.length && box.y < rowBottom) rows[rows.length - 1].push(frame);
    else { rows.push([frame]); rowBottom = box.y + box.height; }
  }
  return rows.flatMap(row => row.sort((a, b) => boxes.get(a.id)!.x - boxes.get(b.id)!.x || boxes.get(a.id)!.y - boxes.get(b.id)!.y || byLayers(a, b)));
}

// Ingombro sul canvas: x e y di un frame dentro una section sono relative alla section.
// absoluteBoundingBox vale anche per i frame ruotati; senza (test) si sommano le posizioni dei contenitori.
function canvasBox(node: SceneNode): { x: number; y: number; width: number; height: number } {
  if ('absoluteBoundingBox' in node && node.absoluteBoundingBox) return node.absoluteBoundingBox;
  const { x, y } = canvasPoint(node);
  return { x, y, width: node.width, height: node.height };
}

function canvasPoint(node: SceneNode): { x: number; y: number } {
  let x = node.x;
  let y = node.y;
  for (let parent = node.parent; parent && parent.type !== 'PAGE' && parent.type !== 'DOCUMENT'; parent = parent.parent) {
    // I figli di un gruppo hanno coordinate relative al primo contenitore che non è un gruppo.
    if (parent.type !== 'GROUP' && 'x' in parent && 'y' in parent) { x += parent.x; y += parent.y; }
  }
  return { x, y };
}

function hasText(frame: FrameNode): boolean {
  return keyedTextNodes(frame).nodes.length > 0;
}

// Frame da esportare: tutti quelli con testi, più gli asset senza testi che il designer vuole in ogni lingua.
function framesToExport(selected: FrameNode[], translateTextless: string[] | undefined): FrameNode[] {
  if (!translateTextless) return selected;
  const wanted = new Set(translateTextless);
  const frames = selected.filter(frame => hasText(frame) || wanted.has(frame.id));
  if (!frames.length) {
    throw new Error('Nessun frame da esportare: i frame selezionati non hanno livelli di testo. Attiva "Crea una copia per ogni lingua" sugli asset da tradurre');
  }
  return frames;
}

function selectionSnapshot(frames = selectedFrames()): FrameInfo[] {
  const labels = frameLabels(frames.map(frame => frame.name));
  return frames.map((frame, index) => {
    const keyed = keyedTextNodes(frame);
    return {
      id: frame.id,
      name: frame.name,
      label: labels[index],
      baseName: managedRole(frame) ? exportBaseName(frame) : stripLanguageSuffix(frame.name),
      width: frame.width,
      height: frame.height,
      sourceLanguage: managedRole(frame) === 'master' ? frame.getPluginData(DATA.primary) || 'EN' : 'EN',
      managedRole: managedRole(frame),
      groupId: groupId(frame) || undefined,
      hiddenTextLayers: keyed.hidden,
      duplicateKeys: keyed.duplicates,
      textLayers: keyed.nodes.map(({ node, key }) => ({ id: node.id, key, text: node.characters, markup: sourceMarkup(node) }))
    };
  });
}

function translationsForGroup(reference: FrameNode, group: string, outputs: FrameNode[]): Record<string, Record<string, string>> {
  const result: Record<string, Record<string, string>> = {};
  if (!group) return result;
  const referenceTexts = keyedTextNodes(reference).nodes;
  const referenceById = new Map(referenceTexts.map(({ node, key }) => [node.getPluginData(DATA.textSource) || node.id, key]));
  const referenceKeys = new Set(referenceTexts.map(({ key }) => key));
  const seenLanguages = new Set<string>();
  for (const output of outputs.filter(node => groupId(node) === group)) {
    const language = output.getPluginData(DATA.language);
    if (seenLanguages.has(language)) throw new Error(`${reference.name}: più export ${language} nello stesso gruppo`);
    seenLanguages.add(language);
    for (const [index, { node, key: ownKey }] of keyedTextNodes(output).nodes.entries()) {
      const sourceId = node.getPluginData(DATA.textSource);
      const key = referenceById.get(sourceId) ?? (referenceKeys.has(ownKey) ? ownKey : referenceTexts[index]?.key);
      if (!key) continue;
      result[key] ??= {};
      if (language in result[key]) throw new Error(`${output.name}: livelli di testo con Key duplicata`);
      result[key][language] = sourceMarkup(node);
    }
  }
  return result;
}

function versionNumber(name: string): number {
  const match = stripLanguageSuffix(name).match(/.*_v(\d+)(?!\d)/);
  return match ? Number(match[1]) : 1;
}

function exportSectionMode(master: FrameNode, outputs: FrameNode[]): ExportSectionMode {
  const saved = master.getPluginData(DATA.sectionMode);
  if (saved === 'none' || saved === 'locale' || saved === 'base' || saved === 'custom') return saved;
  if (master.parent?.type !== 'SECTION') return 'none';
  const variants = outputs.filter(node => groupId(node) === groupId(master) && node.getPluginData(DATA.language).includes('_'));
  return variants.some(node => node.parent === master.parent) ? 'base' : 'locale';
}

// Conta dove si trova ora il MASTER, non dove è nato: un MASTER spostato a mano si aggiorna nella sua pagina attuale.
function exportPageMode(master: FrameNode): ExportPageMode {
  return exportParentPage(master)?.name === 'EXPORT' ? 'export' : 'source';
}

// Impostazioni con cui è nato il gruppo di un MASTER: la UI le ripropone quando si riesporta.
function exportSettings(master: FrameNode, outputs: FrameNode[]): Pick<FrameInfo, 'exportSectionMode' | 'exportSectionName' | 'exportPageMode'> {
  const sectionMode = exportSectionMode(master, outputs);
  const sectionName = sectionMode === 'custom' ? master.getPluginData(DATA.sectionName) : '';
  return { exportSectionMode: sectionMode, ...(sectionName ? { exportSectionName: sectionName } : {}), exportPageMode: exportPageMode(master) };
}

// Le varianti di un gruppo stanno nella pagina del suo MASTER: copie fatte a mano altrove non contano.
function samePage(master: FrameNode, outputs: FrameNode[]): FrameNode[] {
  const page = exportParentPage(master);
  return outputs.filter(node => exportParentPage(node) === page);
}

async function selectionSnapshotWithExports(frames: FrameNode[]): Promise<FrameInfo[]> {
  const snapshot = selectionSnapshot(frames);
  for (let index = 0; index < frames.length; index++) {
    const frame = frames[index];
    if (!managedRole(frame) || frame.getPluginData(DATA.baseName)) continue;
    const legacy = await legacyExportBaseName(frame);
    if (legacy) snapshot[index].baseName = legacy;
  }
  if (!frames.length) return snapshot;
  // Gli export possono stare in EXPORT o nella stessa pagina dei frame selezionati.
  const pages = new Set<PageNode>();
  const exported = exportPage();
  if (exported) pages.add(exported);
  for (const frame of frames) {
    const page = exportParentPage(frame);
    if (page) pages.add(page);
  }
  for (const page of pages) await page.loadAsync();
  const outputs = [...pages].flatMap(page => exportFrames(page)).filter(node => Boolean(managedRole(node)));
  const masters = outputs.filter(node => managedRole(node) === 'master');
  for (let index = 0; index < frames.length; index++) {
    const frame = frames[index];
    if (managedRole(frame) === 'master') {
      Object.assign(snapshot[index], exportSettings(frame, outputs));
      snapshot[index].existingTranslations = translationsForGroup(frame, groupId(frame),
        samePage(frame, outputs).filter(node => managedRole(node) === 'locale'));
      continue;
    }
    if (managedRole(frame)) continue;
    let candidates = masters.filter(node => node.getPluginData(DATA.source) === frame.id);
    if (!candidates.length) {
      const base = nameBase(frame.name);
      candidates = masters.filter(node => exportBaseName(node) === base);
    }
    const latest = candidates.map((node, order) => ({ node, order }))
      .sort((a, b) => versionNumber(b.node.name) - versionNumber(a.node.name) || b.order - a.order)[0]?.node;
    if (latest) {
      Object.assign(snapshot[index], exportSettings(latest, outputs));
      snapshot[index].existingTranslations = translationsForGroup(frame, groupId(latest), samePage(latest, outputs));
    }
  }
  return snapshot;
}

async function sendSelection(): Promise<void> {
  if (generationInProgress) return;
  const revision = ++selectionRevision;
  try {
    const frames = await selectionSnapshotWithExports(selectedFrames());
    if (revision === selectionRevision && !generationInProgress) figma.ui.postMessage({ kind: 'selection', frames });
  } catch (error) {
    if (revision === selectionRevision && !generationInProgress) figma.ui.postMessage({ kind: 'error', message: (error as Error).message });
  }
}

figma.on('selectionchange', () => { void sendSelection(); });
void sendSelection();

function checkTextStyles(node: TextNode): FontName {
  if (node.hasMissingFont) throw new Error(`${node.name}: font mancante nel documento`);
  if (!node.characters) {
    if (node.fontName === figma.mixed) throw new Error(`${node.name}: impossibile determinare il font`);
    return node.fontName;
  }
  const segments = node.getStyledTextSegments(['fontName', 'fontWeight', 'textDecoration', 'fontSize', 'fills']);
  const first = segments[0];
  const fill = JSON.stringify(first.fills);
  for (const segment of segments) {
    if (segment.fontName.family !== first.fontName.family || segment.fontSize !== first.fontSize || JSON.stringify(segment.fills) !== fill) {
      throw new Error(`${node.name}: il livello usa differenze di famiglia, dimensione o colore non supportate`);
    }
  }
  const base = [...segments].sort((a, b) => {
    const aFlags = styleFlags(a);
    const bFlags = styleFlags(b);
    return Number(aFlags.b) + Number(aFlags.i) - Number(bFlags.b) - Number(bFlags.i);
  })[0];
  return base.fontName;
}

function fontTraits(font: FontName): { bold: boolean; italic: boolean } {
  return { bold: /bold|heavy|black|demi/i.test(font.style), italic: /italic|oblique/i.test(font.style) };
}

function fontForSegment(base: FontName, segment: MarkedSegment, available: FontName[]): FontName {
  const baseTraits = fontTraits(base);
  const bold = baseTraits.bold || segment.b;
  const italic = baseTraits.italic || segment.i;
  if (bold === baseTraits.bold && italic === baseTraits.italic) return base;
  const candidates = available.filter(font => font.family === base.family && fontTraits(font).bold === bold && fontTraits(font).italic === italic);
  if (!candidates.length) throw new Error(`Font ${base.family}: variante ${bold ? 'grassetto' : 'normale'}${italic ? ' corsivo' : ''} non disponibile`);
  const preferred = candidates.find(font => /^(bold italic|bold|italic|regular)$/i.test(font.style));
  return preferred ?? candidates[0];
}

async function prepareUpdate(node: TextNode, markup: string, available: FontName[], loaded: Set<string>): Promise<PreparedUpdate> {
  const baseFont = checkTextStyles(node);
  const parsed = parseMarkup(markup);
  const segments = parsed.segments.map(range => ({ range, font: fontForSegment(baseFont, range, available) }));
  // Figma requires every font already present in the text node to be loaded
  // before changing its characters, even if the replacement does not use it.
  const needed = [
    ...node.getStyledTextSegments(['fontName']).map(segment => segment.fontName),
    baseFont,
    ...segments.map(segment => segment.font)
  ];
  for (const font of needed) {
    const key = `${font.family}\u0000${font.style}`;
    if (loaded.has(key)) continue;
    try { await figma.loadFontAsync(font); }
    catch { throw new Error(`Font non disponibile: ${font.family} ${font.style}`); }
    loaded.add(key);
  }
  return { text: parsed.text, baseFont, segments };
}

function applyUpdate(node: TextNode, update: PreparedUpdate): void {
  node.characters = update.text;
  node.fontName = update.baseFont;
  node.textDecoration = 'NONE';
  for (const { range, font } of update.segments) {
    if (range.start === range.end) continue;
    if (font.family !== update.baseFont.family || font.style !== update.baseFont.style) node.setRangeFontName(range.start, range.end, font);
    if (range.u) node.setRangeTextDecoration(range.start, range.end, 'UNDERLINE');
    if (range.s) node.setRangeTextDecoration(range.start, range.end, 'STRIKETHROUGH');
  }
}

// ordered: l'ordine deve essere quello dell'anteprima. Spostare un frame non avvisa la UI, ma cambia l'ordine del canvas:
// le righe dei frame con lo stesso nome ("Banner (1)", "Banner (2)") finirebbero sul frame sbagliato.
function selectedForRequest(frameIds: string[], ordered = true): FrameNode[] {
  const frames = selectedFrames();
  const selectedIds = frames.map(frame => frame.id).sort().join('|');
  if (selectedIds !== [...frameIds].sort().join('|')) throw new Error('La selezione Figma è cambiata: ripeti l’anteprima prima di generare');
  if (ordered && frames.map(frame => frame.id).join('|') !== frameIds.join('|')) {
    void sendSelection();
    throw new Error('I frame sono stati spostati e il loro ordine sul canvas è cambiato: ripeti Genera locales (per l’agente: get_selection e match_selection) prima di generare');
  }
  if (!frames.length) throw new Error('Seleziona almeno un frame');
  if (frames.some(frame => managedRole(frame) === 'locale')) throw new Error('Per rieditare seleziona il frame MASTER');
  return frames;
}

function exportPage(): PageNode | null {
  const pages = figma.root.children.filter(page => page.name === 'EXPORT');
  if (pages.length > 1) throw new Error('Esistono più pagine chiamate EXPORT: rinominale prima di continuare');
  return pages[0] ?? null;
}

function exportFrames(page: PageNode): FrameNode[] {
  const result: FrameNode[] = [];
  const visit = (parent: PageNode | SectionNode): void => {
    for (const child of parent.children) {
      if (child.type === 'FRAME') result.push(child);
      if (child.type === 'SECTION') visit(child);
    }
  };
  visit(page);
  return result;
}

function exportParentPage(node: SceneNode): PageNode | null {
  let parent = node.parent;
  while (parent && parent.type !== 'PAGE') parent = parent.parent;
  return parent?.type === 'PAGE' ? parent : null;
}

// I frame selezionati arrivano dalla selezione della pagina corrente, quindi stanno tutti su una pagina.
function sourcePage(frames: FrameNode[]): PageNode {
  const pages = new Set(frames.map(frame => exportParentPage(frame)));
  const page = [...pages][0];
  if (pages.size !== 1 || !page) throw new Error('I frame selezionati si trovano su pagine diverse');
  return page;
}

// Pagina che ospita (o ospiterà) gli export; null se EXPORT non esiste ancora.
function outputPage(mode: ExportPageMode, frames: FrameNode[]): PageNode | null {
  return mode === 'source' ? sourcePage(frames) : exportPage();
}

function isInside(node: BaseNode, container: BaseNode): boolean {
  for (let parent = node.parent; parent; parent = parent.parent) if (parent === container) return true;
  return false;
}

// Con la section unica tutte le lingue condividono la stessa section, affiancate in colonne come in 'base'.
function sectionKey(language: string, mode: 'locale' | 'base' | 'custom'): string {
  if (mode === 'custom') return '';
  return (mode === 'base' ? language.split('_')[0] : language).toLowerCase();
}

type LayerContainer = PageNode | SectionNode;
type LayerOrderSnapshot = { container: LayerContainer; children: SceneNode[] };

// include limita il riordino ai nodi del plugin: nella pagina dei frame sorgente gli altri livelli restano dove sono.
function orderCanvasLayers(container: LayerContainer, type: 'FRAME' | 'SECTION', snapshots: LayerOrderSnapshot[], include: (node: SceneNode) => boolean = () => true): void {
  const original = [...container.children];
  const ordered = (node: SceneNode): boolean => node.type === type && include(node);
  const backToFront = original.map((node, index) => ({ node, index }))
    .filter(item => ordered(item.node))
    .sort((a, b) => a.node.y - b.node.y || a.node.x - b.node.x || b.index - a.index)
    .map(item => item.node)
    .reverse();
  let next = 0;
  const desired = original.map(node => ordered(node) ? backToFront[next++] : node);
  if (desired.every((node, index) => node.id === original[index].id)) return;
  snapshots.push({ container, children: original });
  desired.forEach((node, index) => {
    if (container.children[index].id !== node.id) container.insertChild(index, node);
  });
}

function nameContexts(frames: FrameNode[], baseNames: Record<string, string>): Map<string, NameContext> {
  return new Map(frames.map((frame, index) => [frame.id, {
    name: baseNames[frame.id] ?? (managedRole(frame) ? exportBaseName(frame) : stripLanguageSuffix(frame.name)),
    index, count: frames.length, width: frame.width, height: frame.height
  }]));
}

// I nomi si calcolano su tutta la selezione (come le anteprime della UI), le sostituzioni solo sui frame esportati.
async function replacementsFor(
  selected: FrameNode[], frames: FrameNode[], targets: string[], primary: string,
  baseNames: Record<string, string>, naming: NamingOptions, pageMode: ExportPageMode
): Promise<Replacement[]> {
  const contexts = nameContexts(selected, baseNames);
  const masters = frames.filter(frame => managedRole(frame) === 'master');
  const page = outputPage(pageMode, selected);
  for (const master of masters) {
    if (!page || exportParentPage(master) !== page) {
      throw new Error(`${master.name}: il MASTER non si trova in EXPORT; per aggiornarlo crea gli export nella stessa pagina dei frame selezionati`);
    }
    if (master.getPluginData(DATA.primary) !== primary) throw new Error(`${master.name}: la lingua principale del MASTER è ${master.getPluginData(DATA.primary)}`);
  }
  if (!page) return [];
  await page.loadAsync();
  const candidates: Replacement[] = [];
  for (const frame of frames) {
    for (const language of targets) {
      if (managedRole(frame) === 'master' && language === primary) continue;
      const desiredName = outputName(contexts.get(frame.id)!, language, naming, new Set());
      const old = exportFrames(page).find(node => {
        if (!managedRole(node) || node.getPluginData(DATA.language) !== language) return false;
        if (managedRole(frame) === 'master') return managedRole(node) === 'locale' && groupId(node) === groupId(frame);
        if (managedRole(node) !== (language === primary ? 'master' : 'locale')) return false;
        return node.name === desiredName;
      });
      if (old) candidates.push({
        id: old.id, name: old.name, language, master: frame.name, frameId: frame.id,
        role: managedRole(old)!
      });
    }
  }
  if (new Set(candidates.map(item => item.id)).size !== candidates.length) {
    throw new Error('Più frame selezionati corrispondono allo stesso export: usa nomi base diversi');
  }
  return candidates;
}

async function generate(request: GenerateRequest): Promise<{ names: string[]; warnings: string[]; page: string }> {
  const selected = selectedForRequest(request.frameIds);
  const primary = normalizeLanguage(request.primary);
  const targets = [...new Set([primary, ...request.targets.map(normalizeLanguage)])];
  if (request.collisionMode !== 'replace' && request.collisionMode !== 'version') throw new Error('Scegli se sostituire l’export o creare una nuova versione');
  const sectionMode = request.sectionMode ?? 'none';
  if (!['none', 'locale', 'base', 'custom'].includes(sectionMode)) throw new Error('Modalità section non valida');
  const sectionName = sectionMode === 'custom' ? (request.sectionName ?? '').trim() : '';
  if (sectionMode === 'custom' && !sectionName) throw new Error('Indica il nome della section');
  const pageMode = request.pageMode ?? 'export';
  if (pageMode !== 'export' && pageMode !== 'source') throw new Error('Pagina degli export non valida');
  const naming = request.naming ?? DEFAULT_NAMING;
  const contexts = nameContexts(selected, request.baseNames);
  const nameLabels = frameLabels(selected.map(frame => frame.name));
  const nameProblems = namingErrors(selected.map((frame, index) => ({ ...contexts.get(frame.id)!, label: nameLabels[index] })), targets, naming);
  if (nameProblems.length) throw new Error(nameProblems.join('\n'));
  const frames = framesToExport(selected, request.translateTextless);
  const candidates = await replacementsFor(selected, frames, targets, primary, request.baseNames, naming, pageMode);
  const replacements = request.collisionMode === 'replace' ? candidates : [];
  if (replacements.map(item => item.id).sort().join('|') !== [...request.confirmedReplacementIds].sort().join('|')) {
    throw new Error('I frame da sostituire sono cambiati: verifica di nuovo la lista');
  }
  const replaceByFrameLanguage = new Map(replacements.map(item => [`${item.frameId}\u0000${item.language}`, item]));
  const snapshot = selectionSnapshot();
  const errors = validateRows(request.rows, snapshot, targets, primary);
  if (errors.length) throw new Error(errors.join('\n'));
  const labels = new Map(snapshot.map(frame => [frame.id, frame.label ?? frame.name]));

  const activeRows = request.rows.filter(row => row.translate);
  const available = (await figma.listAvailableFontsAsync()).map(font => font.fontName);
  const loaded = new Set<string>();
  const updates = new Map<string, Map<string, Map<string, PreparedUpdate>>>();
  const keysByNodeId = new Map<string, Map<string, string>>();
  const updateFor = (frame: FrameNode, language: string, original: TextNode): PreparedUpdate | undefined => {
    const key = keysByNodeId.get(frame.id)!.get(original.id);
    return key === undefined ? undefined : updates.get(frame.id)!.get(language)!.get(key);
  };
  const warnings: string[] = [];
  for (const frame of frames) {
    const keyed = keyedTextNodes(frame);
    const label = labels.get(frame.id)!;
    for (const { name, keys } of keyed.duplicates) warnings.push(`${label}: Key "${name}" duplicata, rinominata in ${keys.join(', ')}`);
    keysByNodeId.set(frame.id, new Map(keyed.nodes.map(({ node, key }) => [node.id, key])));
    const nodeByKey = new Map(keyed.nodes.map(({ node, key }) => [key, node]));
    const perLanguage = new Map<string, Map<string, PreparedUpdate>>();
    for (const language of targets) {
      const byKey = new Map<string, PreparedUpdate>();
      for (const row of activeRows.filter(row => row.frame === label)) {
        const node = nodeByKey.get(row.key)!;
        const resolved = resolveValue(row, language, primary);
        if (resolved.fallback) warnings.push(`${label} / ${row.key} / ${language}: usato ${resolved.sourceLanguage}`);
        const update = await prepareUpdate(node, resolved.markup, available, loaded);
        if (node.textAutoResize === 'NONE' && update.text.length > node.characters.length * 1.2 + 4) {
          warnings.push(`${label} / ${row.key} / ${language}: verifica possibile overflow`);
        }
        byKey.set(row.key, update);
      }
      perLanguage.set(language, byKey);
    }
    updates.set(frame.id, perLanguage);
  }

  let page = outputPage(pageMode, frames);
  const originalPage = figma.currentPage;
  let newPage = false;
  if (!page) {
    try { page = figma.createPage(); page.name = 'EXPORT'; newPage = true; }
    catch { throw new Error('Impossibile creare EXPORT: controlla il limite di pagine del file Figma'); }
  }
  const created: FrameNode[] = [];
  const createdSections: SectionNode[] = [];
  const resizedSections: Array<{ section: SectionNode; width: number; height: number }> = [];
  const positionedSections: Array<{ section: SectionNode; x: number }> = [];
  const movedMasters: Array<{ frame: FrameNode; parent: BaseNode & ChildrenMixin; x: number; y: number }> = [];
  const reorderedLayers: LayerOrderSnapshot[] = [];
  try {
    await page.loadAsync();
    const exportOnly = pageMode === 'export';
    // Nella pagina dei frame sorgente contano solo i nomi degli export: il sorgente Hero_NL non deve spingere l'export a Hero_v2_NL,
    // altrimenti la generazione successiva non troverebbe mai l'export da sostituire.
    const isOutput = (node: SceneNode): boolean => node.type === 'FRAME' && Boolean(managedRole(node));
    const occupied = new Set([
      ...page.children.filter(node => exportOnly || isOutput(node)).map(node => node.name),
      ...exportFrames(page).filter(node => exportOnly || isOutput(node)).map(node => node.name)
    ]);
    const gap = 80;
    const columnWidth = Math.max(
      ...frames.map(frame => frame.width),
      ...exportFrames(page).filter(node => Boolean(managedRole(node))).map(node => node.width)
    );
    // Nella pagina dei frame sorgente gli export si affiancano a destra del contenuto, allineati in alto.
    const contentTop = pageMode === 'source' && page.children.length ? Math.min(...page.children.map(node => node.y)) : 0;
    const pageDone = page.name;
    if (sectionMode !== 'none') {
      const padding = 56;
      const allExportFrames = exportFrames(page);
      const byId = new Map(allExportFrames.map(node => [node.id, node]));
      const sectionByKey = new Map<string, SectionNode>();
      const laneByLanguage = new Map<string, number>();
      let nextSectionX = page.children.length ? Math.max(...page.children.map(node => node.x + node.width)) + gap : 0;
      for (const language of targets) {
        const key = sectionKey(language, sectionMode);
        let section = sectionByKey.get(key);
        if (!section) {
          const name = sectionMode === 'custom' ? sectionName : `${key}/`;
          section = page.children.find((node): node is SectionNode => node.type === 'SECTION' && node.name === name);
          if (section && pageMode === 'source' && frames.some(frame => !managedRole(frame) && isInside(frame, section!))) {
            throw new Error(`La section "${name}" contiene i frame selezionati: scegli un altro nome o crea gli export in EXPORT`);
          }
          if (!section) {
            section = figma.createSection();
            createdSections.push(section);
            page.appendChild(section);
            section.name = name;
            section.fills = [SECTION_FILL];
            section.x = nextSectionX;
            section.y = contentTop;
            section.resize(columnWidth + padding * 2, padding * 2 + Math.max(...frames.map(frame => frame.height)));
            nextSectionX += section.width + gap;
          } else {
            resizedSections.push({ section, width: section.width, height: section.height });
          }
          sectionByKey.set(key, section);
        }
        const oldLane = section.children.find((node): node is FrameNode =>
          node.type === 'FRAME' && managedRole(node) !== undefined && node.getPluginData(DATA.language) === language);
        const used = [...laneByLanguage].filter(([code]) => sectionKey(code, sectionMode) === key).map(([, x]) => x + columnWidth + gap);
        const existing = oldLane ? [] : section.children.filter(node => node.type === 'FRAME').map(node => node.x + node.width + gap);
        laneByLanguage.set(language, Math.max(padding, oldLane?.x ?? padding, ...used, ...existing));
      }
      const targetSections = [...new Set(sectionByKey.values())];
      let nextRowY = Math.max(padding, ...targetSections.flatMap(section => section.children.map(node => node.y + node.height + gap)));
      const selectedMasters: FrameNode[] = [];
      for (const frame of frames) {
        const existingMaster = managedRole(frame) === 'master' && request.collisionMode === 'replace';
        const context = contexts.get(frame.id)!;
        const groupNames = request.collisionMode === 'version' ? outputGroupNames(context, targets, naming, occupied) : null;
        const masterSection = sectionByKey.get(sectionKey(primary, sectionMode))!;
        const oldMaster = replaceByFrameLanguage.get(`${frame.id}\u0000${primary}`);
        const oldMasterNode = oldMaster ? byId.get(oldMaster.id) : undefined;
        const rowY = existingMaster && frame.parent === masterSection ? frame.y
          : oldMasterNode?.parent === masterSection ? oldMasterNode.y : nextRowY;
        let master = frame;
        if (existingMaster && frame.parent !== masterSection) {
          if (!frame.parent || !('appendChild' in frame.parent)) throw new Error(`${frame.name}: parent del MASTER non valido`);
          movedMasters.push({ frame, parent: frame.parent, x: frame.x, y: frame.y });
          masterSection.appendChild(frame);
          frame.x = laneByLanguage.get(primary)!;
          frame.y = rowY;
        }
        if (!existingMaster) {
          master = frame.clone();
          created.push(master);
          masterSection.appendChild(master);
          master.name = oldMaster?.name ?? groupNames?.get(primary) ?? outputName(context, primary, naming, occupied);
          master.x = laneByLanguage.get(primary)!;
          master.y = rowY;
          const copiedTexts = textNodes(master);
          const originals = textNodes(frame);
          tagTextSources(originals, copiedTexts, frame.name);
          originals.forEach((original, index) => {
            const update = updateFor(frame, primary, original);
            if (update) applyUpdate(copiedTexts[index], update);
          });
          tagFrame(master, 'master', oldMasterNode ? groupId(oldMasterNode) || master.id : master.id,
            primary, primary, frame.getPluginData(DATA.source) || frame.id, nameBase(context.name));
        } else {
          master.setPluginData(DATA.baseName, nameBase(context.name));
        }
        selectedMasters.push(master);
        for (const language of targets.filter(code => code !== primary)) {
          const section = sectionByKey.get(sectionKey(language, sectionMode))!;
          const oldCandidate = replaceByFrameLanguage.get(`${frame.id}\u0000${language}`);
          const old = oldCandidate ? byId.get(oldCandidate.id) : undefined;
          const clone = master.clone();
          created.push(clone);
          section.appendChild(clone);
          clone.name = old?.name ?? groupNames?.get(language) ?? outputName(context, language, naming, occupied);
          clone.x = laneByLanguage.get(language)!;
          clone.y = old?.parent === section ? old.y : rowY;
          tagFrame(clone, 'locale', groupId(master), language, primary, master.getPluginData(DATA.source), nameBase(context.name));
          const copiedTexts = textNodes(clone);
          const originals = textNodes(frame);
          tagTextSources(originals, copiedTexts, frame.name);
          originals.forEach((original, index) => {
            const update = updateFor(frame, language, original);
            if (update) applyUpdate(copiedTexts[index], update);
          });
        }
        if (rowY === nextRowY) nextRowY += Math.max(frame.height, master.height) + gap;
      }
      for (const section of targetSections) {
        const children = section.children.filter(node => node.type === 'FRAME');
        section.resize(
          Math.max(section.width, padding, ...children.map(node => node.x + node.width + padding)),
          Math.max(section.height, padding, ...children.map(node => node.y + node.height + padding))
        );
      }
      let sectionX = Math.max(0, ...page.children.filter(node => !targetSections.includes(node as SectionNode)).map(node => node.x + node.width + gap));
      for (const section of targetSections) {
        if (!createdSections.includes(section)) positionedSections.push({ section, x: section.x });
        section.x = sectionX;
        sectionX += section.width + gap;
      }
      for (const section of targetSections) {
        orderCanvasLayers(section, 'FRAME', reorderedLayers, node => exportOnly || isOutput(node));
      }
      orderCanvasLayers(page, 'SECTION', reorderedLayers, node => exportOnly || targetSections.includes(node as SectionNode));
      await figma.setCurrentPageAsync(page);
      page.selection = selectedMasters;
      figma.viewport.scrollAndZoomIntoView(selectedMasters);
      for (const old of replacements) byId.get(old.id)?.remove();
      for (const master of selectedMasters) rememberSettings(master, sectionMode, sectionName);
      return { names: created.map(node => node.name), warnings, page: pageDone };
    }
    const columnX = new Map(targets.map((language, index) => [language, index * (columnWidth + gap)]));
    // Nella pagina dei frame gli export formano un'area a destra del contenuto del designer e i gruppi si impilano
    // in verticale, come in EXPORT: aggiungere una lingua a un gruppo precedente allarga la sua riga senza invadere le altre.
    const designerContent = page.children.filter(node => !isOutput(node));
    const placedOutputs = page.children.filter(isOutput);
    const originX = pageMode === 'source'
      ? Math.max(0, ...designerContent.map(node => node.x + node.width + gap), placedOutputs.length ? Math.min(...placedOutputs.map(node => node.x)) : 0)
      : 0;
    let nextY = pageMode === 'source'
      ? placedOutputs.length ? Math.max(...placedOutputs.map(node => node.y + node.height)) + gap : contentTop
      : page.children.length ? Math.max(...page.children.map(node => node.y + node.height)) + gap : 0;
    const selectedMasters: FrameNode[] = [];
    for (const frame of frames) {
      const existingMaster = managedRole(frame) === 'master' && request.collisionMode === 'replace';
      const context = contexts.get(frame.id)!;
      const groupNames = request.collisionMode === 'version' ? outputGroupNames(context, targets, naming, occupied) : null;
      const oldMaster = replaceByFrameLanguage.get(`${frame.id}\u0000${primary}`);
      const oldMasterNode = oldMaster ? exportFrames(page).find(node => node.id === oldMaster.id) : undefined;
      const rowY = existingMaster ? frame.y : oldMasterNode?.parent === page ? oldMasterNode.y : nextY;
      let master = frame;
      if (!existingMaster) {
        master = frame.clone();
        created.push(master);
        page.appendChild(master);
        master.name = oldMaster?.name ?? groupNames?.get(primary) ?? outputName(context, primary, naming, occupied);
        master.x = oldMasterNode?.parent === page ? oldMasterNode.x : originX;
        master.y = rowY;
        const copiedTexts = textNodes(master);
        const originals = textNodes(frame);
        tagTextSources(originals, copiedTexts, frame.name);
        originals.forEach((original, index) => {
          const update = updateFor(frame, primary, original);
          if (update) applyUpdate(copiedTexts[index], update);
        });
        tagFrame(master, 'master', oldMasterNode ? groupId(oldMasterNode) || master.id : master.id,
          primary, primary, frame.getPluginData(DATA.source) || frame.id, nameBase(context.name));
      } else {
        master.setPluginData(DATA.baseName, nameBase(context.name));
      }
      selectedMasters.push(master);
      const group = groupId(master);
      for (const language of targets.filter(code => code !== primary)) {
        const oldCandidate = replaceByFrameLanguage.get(`${frame.id}\u0000${language}`);
        const old = oldCandidate ? exportFrames(page).find(node => node.id === oldCandidate.id) : undefined;
        const clone = master.clone();
        created.push(clone);
        page.appendChild(clone);
        clone.name = old?.name ?? groupNames?.get(language) ?? outputName(context, language, naming, occupied);
        clone.x = master.x + columnX.get(language)!;
        clone.y = master.y;
        tagFrame(clone, 'locale', group, language, primary, master.getPluginData(DATA.source), nameBase(context.name));
        const copiedTexts = textNodes(clone);
        const originals = textNodes(frame);
        tagTextSources(originals, copiedTexts, frame.name);
        originals.forEach((original, index) => {
          const update = updateFor(frame, language, original);
          if (update) applyUpdate(copiedTexts[index], update);
        });
      }
      if (!existingMaster && !oldMasterNode) nextY += master.height + gap;
    }
    orderCanvasLayers(page, 'FRAME', reorderedLayers, node => exportOnly || isOutput(node));
    await figma.setCurrentPageAsync(page);
    page.selection = selectedMasters;
    figma.viewport.scrollAndZoomIntoView(selectedMasters);
    for (const old of replacements) {
      const node = exportFrames(page).find(child => child.id === old.id);
      if (node) node.remove();
    }
    for (const master of selectedMasters) rememberSettings(master, sectionMode, sectionName);
    return { names: created.map(node => node.name), warnings, page: pageDone };
  } catch (error) {
    for (const node of created) if (!node.removed) node.remove();
    for (const { frame, parent, x, y } of movedMasters.reverse()) {
      if (!frame.removed) { parent.appendChild(frame); frame.x = x; frame.y = y; }
    }
    for (const node of createdSections) if (!node.removed) node.remove();
    for (const { section, x } of positionedSections) if (!section.removed) section.x = x;
    for (const { section, width, height } of resizedSections) if (!section.removed) section.resize(width, height);
    for (const { container, children } of reorderedLayers.reverse()) {
      if (container.removed) continue;
      children.filter(node => !node.removed && node.parent === container)
        .forEach((node, index) => container.insertChild(index, node));
    }
    if (newPage && figma.currentPage === page) await figma.setCurrentPageAsync(originalPage);
    if (newPage && !page.removed) page.remove();
    throw error;
  }
}

function rememberSettings(master: FrameNode, sectionMode: ExportSectionMode, sectionName: string): void {
  master.setPluginData(DATA.sectionMode, sectionMode);
  master.setPluginData(DATA.sectionName, sectionName);
}

async function planFor(message: InspectRequest): Promise<{ replacements: Replacement[]; selections: Array<{ frame: string; language: string; action: 'master' | 'replace' | 'create' }> }> {
  const selected = selectedForRequest(message.frameIds);
  const frames = framesToExport(selected, message.translateTextless);
  const primary = normalizeLanguage(message.primary);
  const targets = [...new Set([primary, ...message.targets.map(normalizeLanguage)])];
  const pageMode = message.pageMode ?? 'export';
  if (pageMode !== 'export' && pageMode !== 'source') throw new Error('Pagina degli export non valida');
  const replacements = await replacementsFor(selected, frames, targets, primary, message.baseNames, message.naming ?? DEFAULT_NAMING, pageMode);
  const selections = frames.flatMap(frame => targets.map(language => ({
    frame: frame.name,
    language,
    action: (managedRole(frame) === 'master' && language === primary ? 'master' : replacements.some(item => item.frameId === frame.id && item.language === language) ? 'replace' : 'create') as 'master' | 'replace' | 'create'
  })));
  return { replacements, selections };
}

// Dopo una generazione Figma seleziona i MASTER: per ripetere plan/generate sugli stessi frame sorgente
// (per esempio dopo le Traduzioni AI) l'agente indica gli id e il plugin ripristina la selezione.
async function ensureSelection(frameIds: string[]): Promise<void> {
  if (selectedFrames().map(frame => frame.id).sort().join('|') === [...frameIds].sort().join('|')) return;
  const frames: FrameNode[] = [];
  for (const id of frameIds) {
    const node = await figma.getNodeByIdAsync(id);
    if (!node || node.type !== 'FRAME' || node.removed) throw new Error('Un frame selezionato non esiste più: seleziona di nuovo i frame in Figma e ripeti l’abbinamento');
    frames.push(node);
  }
  const page = sourcePage(frames);
  await figma.setCurrentPageAsync(page);
  page.selection = frames;
}

// Comandi inviati dal server MCP tramite il bridge: riusano gli stessi flussi della UI.
async function loadArchive(): Promise<Archive> {
  if (archive) return archive;
  let stored: unknown = null;
  try { stored = await figma.clientStorage.getAsync(PROFILES_KEY); }
  catch { /* Senza archiviazione locale restano disponibili i Profili di base. */ }
  const loaded = new Archive(BASE_PROFILES, readArchiveState(stored));
  profileNotices = loaded.reconcile();
  archive = loaded;
  if (profileNotices.length) await persistArchive(loaded);
  return loaded;
}

function persistArchive(current: Archive): Promise<void> {
  const snapshot = JSON.parse(JSON.stringify(current.state));
  profilesWrite = profilesWrite.catch(() => {}).then(() => figma.clientStorage.setAsync(PROFILES_KEY, snapshot));
  return profilesWrite;
}

function profilesState(current: Archive): ProfilesState {
  return { profiles: current.list(), selected: current.state.selected, notices: profileNotices };
}

// Unica porta d'accesso all'archivio, per la UI e per l'agente: dopo ogni modifica la UI riceve lo stato aggiornato.
async function profileAction(request: ProfileAction, origin: 'ui' | 'agent'): Promise<unknown> {
  const current = await loadArchive();
  const { data, changed } = runProfileAction(current, request);
  if (changed) {
    await persistArchive(current);
    const selected = request.action === 'select' ? current.selected() : undefined;
    figma.ui.postMessage({ kind: 'profiles-state', ...profilesState(current), ...(selected !== undefined ? { applied: selected, by: origin } : {}) });
  }
  return data;
}

async function runAgentCommand(message: AgentCommandMessage): Promise<unknown> {
  if (message.command === 'profiles') return profileAction(message.payload as ProfileAction, 'agent');
  if (message.command === 'snapshot') {
    const ids = (message.payload as { frameIds?: string[] } | undefined)?.frameIds;
    let frames: FrameNode[];
    if (ids) {
      frames = [];
      for (const id of ids) {
        const node = await figma.getNodeByIdAsync(id);
        if (node && node.type === 'FRAME') frames.push(node);
      }
    } else {
      frames = selectedFrames();
    }
    return { frames: await selectionSnapshotWithExports(frames) };
  }
  if (message.command === 'plan' || message.command === 'generate') {
    await ensureSelection((message.payload as { frameIds: string[] }).frameIds);
  }
  if (message.command === 'plan') return planFor(message.payload as InspectRequest);
  if (message.command === 'generate') {
    generationInProgress = true;
    try { return await generate(message.payload as GenerateRequest); }
    finally { generationInProgress = false; await sendSelection(); }
  }
  throw new Error(`Comando sconosciuto: ${String(message.command)}`);
}

figma.ui.onmessage = async (message: GenerateRequest | InspectRequest | SaveLanguageSettingsRequest | ReadLocalsRequest | ProfilesRequest | AgentCommandMessage | { kind: 'ready' }) => {
  if (message.kind === 'ready') {
    let settings: unknown = DEFAULT_LANGUAGE_SETTINGS;
    try { settings = await figma.clientStorage.getAsync(LANGUAGE_SETTINGS_KEY); }
    catch { /* A fresh configuration is still usable if local storage is unavailable. */ }
    // L'archivio dei profili arriva prima delle impostazioni: la UI li ha entrambi quando ridisegna.
    const current = await loadArchive();
    figma.ui.postMessage({ kind: 'profiles-state', ...profilesState(current) });
    profileNotices = [];
    figma.ui.postMessage({ kind: 'language-settings', settings: readLanguageSettings(settings) });
    await sendSelection();
    return;
  }
  if (message.kind === 'profiles') {
    try {
      figma.ui.postMessage({ kind: 'profiles-result', requestId: message.requestId, ok: true, data: await profileAction(message.request, 'ui') });
    } catch (error) {
      figma.ui.postMessage({ kind: 'profiles-result', requestId: message.requestId, ok: false, error: (error as Error).message });
    }
    return;
  }
  if (message.kind === 'agent-command') {
    try {
      figma.ui.postMessage({ kind: 'agent-result', id: message.id, ok: true, data: await runAgentCommand(message) });
    } catch (error) {
      figma.ui.postMessage({ kind: 'agent-result', id: message.id, ok: false, error: (error as Error).message });
    }
    return;
  }
  try {
    if (message.kind === 'save-language-settings') {
      const settings = readLanguageSettings(message.settings);
      settingsWrite = settingsWrite.catch(() => {}).then(() => figma.clientStorage.setAsync(LANGUAGE_SETTINGS_KEY, settings));
      await settingsWrite;
    } else if (message.kind === 'read-locals') {
      const frames = selectedForRequest(message.frameIds, false);
      const snapshot = await selectionSnapshotWithExports(frames);
      selectedForRequest(message.frameIds, false);
      figma.ui.postMessage({ kind: 'locals-source', frames: snapshot });
    } else if (message.kind === 'inspect') {
      figma.ui.postMessage({ kind: 'generation-plan', ...await planFor(message) });
    } else if (message.kind === 'generate') {
      generationInProgress = true;
      let result: { names: string[]; warnings: string[]; page: string };
      try { result = await generate(message); }
      finally { generationInProgress = false; await sendSelection(); }
      figma.ui.postMessage({ kind: 'done', ...result });
    }
  } catch (error) {
    figma.ui.postMessage({ kind: 'error', message: (error as Error).message });
  }
};
