import { parseDocument, Scalar, isScalar, isSeq, isMap } from 'yaml'

// Profile editor over the stack's YAML files. Edits go into the parsed document in place, so comments, order
// and the flow style of rows survive a save; only the touched values change.
const YAML_OPTS = { lineWidth: 0 }

let ctx = null
const P = { tab: 'base', sec: 0, files: {}, carriers: null, carriersEmpty: [], carriersKey: '', carriersFailed: '', carriersFrom: '', carriersBusy: false, loadedRoot: '', invalid: new Set(), target: '' }

export function initProfiles(c) { ctx = c }

const cfg = () => ctx.stack.profiles
const fileOf = tab => `${ctx.S.root}/${cfg().dir}/${tab === 'base' ? cfg().base : cfg().override(tab)}`
const dirty = () => Object.values(P.files).some(f => f.dirty)

// Only a file that does not exist counts as empty; a file that exists but cannot be read must never be overwritten.
async function readOrNull(path) {
  if (!(await ctx.api.exists(path))) return null
  return ctx.api.readText(path)
}
async function load(tab) {
  const path = fileOf(tab), files = P.files
  const f = { path, original: null, doc: null, dirty: false, rev: 0, error: '' }
  try {
    f.original = await readOrNull(path)
    f.doc = parseDocument(f.original ?? '')
    if (f.doc.errors.length) f.error = `${path} není platný YAML: ${f.doc.errors[0].message}`
    else f.error = shapeError(f.doc, path)
  } catch (err) { f.error = `${path} nejde přečíst: ${err}` }
  // Two loads of one file can overlap (a tab click during a background load): the first one stays, it may be edited already.
  if (!files[tab]) files[tab] = f
}

// Loads what the current tab needs; call before rendering the view.
export async function prepareProfiles() {
  if (P.loadedRoot !== ctx.S.root) { P.files = {}; P.carriers = null; P.carriersKey = ''; P.carriersFailed = ''; P.carriersFrom = ''; P.tab = 'base'; P.sec = 0; P.loadedRoot = ctx.S.root; P.invalid.clear() }
  if (!tabList().includes(P.tab)) P.tab = 'base'
  if (!P.files.base) await load('base')
  await loadVersions()
}
// Every version's override is checked: a zone renamed or removed in base can break one that is not open.
async function loadVersions() { for (const v of ctx.S.versions) if (!P.files[v.tag]) await load(v.tag) }

/* values */
const ZONES = ['locations', 'zones']
const toJS = node => (node && typeof node.toJSON === 'function' ? node.toJSON() : node)
function field(f) {
  const base = P.files.base.doc, over = P.tab === 'base' ? null : P.files[P.tab].doc
  const own = !over || over.hasIn(f.path)
  const src = over && own ? over : base
  return { own, value: toJS(src.getIn(f.path)), doc: P.tab === 'base' ? base : over }
}
// What configure sees for a version: its override where it has one, base elsewhere.
function valueFor(tab, path) {
  const over = tab === 'base' ? null : P.files[tab].doc
  return toJS((over?.hasIn(path) ? over : P.files.base.doc).getIn(path))
}

// Rows configure cannot carry out as meant: a country in an undeclared zone, a carrier without a number or listed twice
// (configure pairs carriers by packeta_id, so a second row adds nothing).
function problems(tab) {
  if (!P.files.base?.doc || !P.files[tab]?.doc || P.files.base.error || P.files[tab].error) return []
  const out = []
  const zones = valueFor(tab, ZONES) ?? []
  cfg().sections.forEach((sec, s) => sec.fields.forEach((f, fi) => {
    if (f.type !== 'table') return
    const rows = valueFor(tab, f.path) ?? []
    for (const c of f.cols) {
      const seen = new Set()
      rows.forEach((r, i) => {
        const v = r?.[c.k], at = { tab, sec: s, id: `${s}.${fi}`, i, k: c.k }
        if (c.type === 'zone' && !zones.map(String).includes(String(v ?? ''))) out.push({ ...at, msg: v ? `zóna „${v}“ není mezi zónami` : 'země nemá zónu' })
        if (c.type === 'iso' && !COUNTRIES.some(x => x.id === v)) out.push({ ...at, msg: v ? `${v} není kód země` : 'chybí země' })
        // A country belongs to one zone, so it is declared once; customer addresses may share a country.
        else if (c.type === 'iso' && f.path.join() === 'locations,countries' && seen.has(v)) out.push({ ...at, msg: `země ${v} už v seznamu je` })
        if (c.type === 'iso') seen.add(v)
        if (c.type !== 'carrier') return
        const id = typeof v === 'string' || typeof v === 'number' ? String(v).trim() : ''
        if (!id) out.push({ ...at, msg: 'chybí dopravce Zásilkovny' })
        else if (!/^(\d+|zpoint)$/.test(id)) out.push({ ...at, msg: `${id} není číslo dopravce` })
        else if (seen.has(id)) out.push({ ...at, msg: `dopravce ${id} už v seznamu je` })
        seen.add(id)
      })
    }
  }))
  return out
}
// A version removed from the stack still counts while it has unsaved edits: they would be written.
// A version removed from the stack keeps its tab while it has unsaved edits: they would be written, so they must stay fixable.
const tabList = () => ['base', ...ctx.S.versions.map(v => v.tag), ...Object.keys(P.files).filter(t => t !== 'base' && P.files[t].dirty && !ctx.S.versions.some(v => v.tag === t))]
const activeTabs = () => tabList().filter(t => P.files[t])
// A file that cannot be read or parsed cannot be checked either: a change in base could break it unseen.
const allProblems = () => activeTabs().flatMap(t => (P.files[t].error ? [{ tab: t, msg: P.files[t].error }] : problems(t)))
const problemLine = p => (p.sec === undefined ? `${scopeLabel(p.tab)}: ${p.msg}` : `${scopeLabel(p.tab)} › ${cfg().sections[p.sec].title}, řádek ${p.i + 1}: ${p.msg}`)
function scalar(doc, v) {
  const n = doc.createNode(v)
  // Matches the hand-written files: plain only for simple identifiers, everything else double-quoted.
  if (typeof v === 'string' && !/^[A-Za-z_][\w.-]*$/.test(v)) n.type = Scalar.QUOTE_DOUBLE
  return n
}
function row(doc, r) {
  const n = doc.createNode({})
  n.flow = true
  for (const [k, v] of Object.entries(r)) if (v !== undefined && v !== '' && v !== false) n.set(k, scalar(doc, v))
  return n
}
function list(doc, items) {
  const seq = doc.createNode([])
  for (const it of items ?? []) seq.add(it && typeof it === 'object' ? row(doc, it) : scalar(doc, it))
  return seq
}
// The editor knows each field as a list of scalars, a list of maps or a scalar; anything else it cannot show safely.
function shapeError(doc, path) {
  if (doc.contents !== null && !isMap(doc.contents)) return `${path}: na nejvyšší úrovni musí být sekce (mapa), ne ${typeof doc.toJS()}.`
  for (const sec of cfg().sections) {
    for (const f of sec.fields) {
      for (let i = 1; i < f.path.length; i++) {
        const parent = doc.getIn(f.path.slice(0, i), true)
        if (parent !== undefined && parent !== null && !isMap(parent)) return `${path}: ${f.path.slice(0, i).join('.')} musí být sekce (mapa).`
      }
      const n = doc.getIn(f.path, true)
      if (n === undefined || n === null) continue
      const ok = f.type === 'text' ? isScalar(n)
        : isSeq(n) && n.items.every(it => (f.type === 'chips' ? isScalar(it) : isMap(it)))
      if (!ok) return `${path}: pole ${f.path.join('.')} má jiný tvar, než editor čeká (${f.type === 'text' ? 'hodnota' : f.type === 'chips' ? 'seznam hodnot' : 'seznam záznamů'}).`
    }
  }
  return ''
}
// Changes the value of an existing scalar in place, so its inline comment and quoting survive.
function setValue(doc, path, v) {
  const n = doc.getIn(path, true)
  if (!isScalar(n)) return doc.setIn(path, scalar(doc, v))
  n.value = v
  if ((!n.type || n.type === Scalar.PLAIN) && typeof v === 'string' && !/^[A-Za-z_][\w.-]*$/.test(v)) n.type = Scalar.QUOTE_DOUBLE
}
function touch() { const f = P.files[P.tab]; f.dirty = true; f.rev++ }

/* render */
const esc = s => ctx.esc(s)
const scopeLabel = t => (t === 'base' ? 'Všechny verze' : `Jen ${t}`)
const tabsHtml = () => tabList().map(t => `<button type="button" data-pt="${esc(t)}" aria-pressed="${t === P.tab}">${esc(scopeLabel(t))}</button>`).join('')
const fileLabel = t => (t === 'base' ? cfg().base : cfg().override(t))
export function profilesView() {
  // Leaving the view drops what was typed but invalid (it never reached the document); say so instead of hiding it.
  if (P.invalid.size) { P.invalid.clear(); ctx.line('⚠ Neplatné hodnoty z formuláře profilů jsem zahodil, pole ukazují poslední platnou hodnotu.', 'w') }
  let h = `<div class="pscope"><span class="fl">Upravuješ</span><div class="seg" id="ptabs" role="group" aria-label="Které nastavení upravuješ">${tabsHtml()}</div>
   <p class="help">${P.tab === 'base' ? `Nastavení pro všechny verze (<code>${esc(cfg().dir)}/${esc(cfg().base)}</code>). Jednotlivé verze ho můžou přepsat.`
     : `Odchylky jen pro ${esc(P.tab)} (<code>${esc(cfg().dir)}/${esc(fileLabel(P.tab))}</code>). Co tu nepřepíšeš, bere se z nastavení pro všechny verze.`}</p></div>`
  const broken = [P.files.base, P.files[P.tab]].find(f => f?.error)
  if (broken) return h + `<div class="alert"><b>Profil nejde upravit.</b><span>${esc(broken.error)}</span><button class="btn" type="button" data-preload>Načíst znovu</button></div>`
  h += '<div class="alert" id="pstale" hidden></div>'
  const secs = cfg().sections
  if (P.sec >= secs.length) P.sec = 0
  const sec = secs[P.sec]
  if (sec.fields.some(f => f.carriers)) ensureCarriers()
  h += `<div class="pgrid"><nav class="psecs" aria-label="Sekce profilu">${secs.map((x, i) => {
    const over = P.tab !== 'base' && x.fields.some(f => P.files[P.tab].doc.hasIn(f.path))
    return `<button type="button" data-psec="${i}" aria-current="${i === P.sec}">${esc(x.title)}${over ? '<span class="meta">přepsáno</span>' : ''}</button>`
  }).join('')}</nav>
   <div class="pbody"><h3>${esc(sec.title)}</h3><p class="help">${esc(sec.help)}</p><p class="effect">${esc(sec.effect)}</p>
   ${sec.fields.map((f, fi) => fieldView(f, `${P.sec}.${fi}`)).join('')}</div></div>`
  h += `<details class="pyaml"><summary>Zobrazit YAML (${esc(fileLabel(P.tab))})</summary><pre class="yaml" id="pyaml"></pre></details>`
  h += `<div class="pfoot">
   <div class="grp"><span id="pstate"></span><button class="btn" type="button" data-pdiscard>Zahodit změny</button><button class="btn pri" type="button" data-psave>Uložit</button></div>
   <div class="grp"><label class="fl" for="ptarget">Použít na obchod</label><select id="ptarget" class="btn"></select>
    <button class="btn" type="button" data-pdry>Ukázat, co se změní</button><button class="btn red" type="button" data-papply>Použít</button></div>
   <p class="help">„Použít“ promítne profil do obchodu vybrané verze (<code>make configure</code> běží v jejím kontejneru, proto jen běžící verze). „Ukázat, co se změní“ změny jen vypíše do konzole. Obě nejdřív uloží neuložené změny.</p></div>`
  return h
}
function fieldView(f, id) {
  const { own, value } = field(f)
  const ro = !own
  const head = `<div class="fh">${f.label ? `<span class="fl">${esc(f.label)}</span>` : '<span class="fl"></span>'}${P.tab === 'base' ? '' : ro
    ? `<span class="meta">ze společného nastavení</span><button class="btn" type="button" data-povr="${id}">Upravit jen pro ${esc(P.tab)}</button>`
    : `<span class="meta">jen pro ${esc(P.tab)}</span><button class="btn ghost" type="button" data-preset="${id}">Vrátit na společné</button>`}</div>`
  const dis = ro ? 'disabled' : ''
  let body = ''
  if (f.type === 'text') body = `<input class="pin" data-f="${id}" value="${esc(value ?? '')}" ${dis} aria-label="${esc(f.label)}">`
  if (f.type === 'chips') {
    body = `<div class="chips">${(value ?? []).map((c, i) => `<span class="chip">${ro ? esc(c) : `<button type="button" class="cl" title="Přejmenovat" data-pren="${id}:${i}">${esc(c)}</button><button type="button" aria-label="Odebrat ${esc(c)}" data-pdel="${id}:${i}">×</button>`}</span>`).join('')}${ro ? '' : `<input data-padd="${id}" placeholder="${esc(f.placeholder || '+ přidat, Enter')}">`}</div>`
  }
  if (f.type === 'table') {
    const zones = toJS(field({ path: ZONES }).value) ?? []
    body = `<div class="scroll"><table class="tb"><thead><tr>${f.cols.map(c => `<th${c.w ? ` style="width:${c.w}px"` : ''}>${esc(c.label)}</th>`).join('')}<th style="width:34px"></th></tr></thead><tbody>` +
      (value ?? []).map((r, i) => `<tr>${f.cols.map(c => `<td>${cell(c, r?.[c.k], `${id}:${i}:${c.k}`, dis, zones)}</td>`).join('')}<td>${ro ? '' : `<button class="rowdel" type="button" aria-label="Odebrat řádek" data-pdel="${id}:${i}">×</button>`}</td></tr>`).join('') +
      `</tbody></table></div><ul class="perr" data-perr="${id}"></ul>${ro ? '' : `<button class="add" type="button" data-prow="${id}">+ Přidat řádek</button>`}` +
      (f.carriers ? `<p class="help" id="cnote">${carrierNoteHtml()}</p>` : '')
  }
  return `<div class="pfield">${head}${body}</div>`
}
const carrierNoteHtml = () => esc(carrierNote()) + ((P.carriersFailed === carrierKey() || (carrierList() && P.carriersEmpty.length)) && !P.carriersBusy ? ' <button class="add" type="button" data-pcarriers>Načíst znovu</button>' : '')
const ZPOINT = { id: 'zpoint', name: 'Zásilkovna výdejní místa (všechny země)' }
const carrierName = id => (carrierList() ?? [ZPOINT]).find(x => x.id === String(id ?? ''))?.name ?? ''
function carrierNote() {
  if (P.carriersBusy) return 'Načítám seznam dopravců Zásilkovny z běžící verze…'
  if (carrierList()) return `Dopravce vyber ze seznamu dopravců Zásilkovny pro země z profilu (načteno z ${P.carriersFrom}), nebo zadej jeho číslo.` +
    (P.carriersEmpty.length ? ` Pro ${P.carriersEmpty.join(', ').toUpperCase()} make carriers nevrátil žádného dopravce (podrobnosti v konzoli).` : '')
  if (P.carriersFailed === carrierKey()) return 'Seznam dopravců se nepodařilo načíst (podrobnosti v konzoli), dopravce zadej číslem (packeta_id).'
  return 'Seznam dopravců se načítá z běžící verze — teď žádná neběží, takže dopravce zadej číslem (packeta_id).'
}
function cell(c, v, key, dis, zones) {
  if (c.type === 'bool') return `<input type="checkbox" data-c="${key}" ${v ? 'checked' : ''} ${dis} aria-label="${esc(c.label)}">`
  if (c.type === 'zone') {
    const opts = zones.includes(v) || !v ? zones : [v, ...zones]
    return `<select data-c="${key}" ${dis} aria-label="${esc(c.label)}">${v ? '' : '<option value="" selected>— vyber —</option>'}${opts.map(z => `<option value="${esc(z)}" ${z === v ? 'selected' : ''}>${esc(z)}</option>`).join('')}</select>`
  }
  if (c.type === 'carrier' || c.type === 'iso') return `<button type="button" class="pick" data-c="${key}" data-ppick="${key}" data-val="${esc(v ?? '')}" ${dis} aria-label="${esc(`${c.label}: ${v ?? 'nevybráno'}`)}">${pickLabel(c.type, v)}</button>`
  const attrs = c.type === 'number' ? 'inputmode="decimal"' : ''
  return `<input data-c="${key}" value="${esc(v ?? '')}" ${attrs} ${c.optional ? 'placeholder="—"' : ''} ${dis} aria-label="${esc(c.label)}">`
}
// ISO 3166-1 alpha-2 codes with Czech names from the system, so the list needs no translations of its own.
const REGIONS = new Intl.DisplayNames(['cs'], { type: 'region' })
const COUNTRIES = `AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS XK YE YT ZA ZM ZW`
  .split(' ').map(id => ({ id, name: REGIONS.of(id) })).sort((a, b) => a.name.localeCompare(b.name, 'cs'))
function pickLabel(type, v) {
  if (v === undefined || v === null || v === '') return '<span class="meta">— vyber —</span>'
  const name = type === 'iso' ? COUNTRIES.find(x => x.id === v)?.name : carrierName(v)
  return `<b>${esc(v)}</b>${name ? ` <span class="meta">${esc(name)}</span>` : ''}`
}
// Search ignores case and diacritics: "madarsko" finds Maďarsko.
const fold = s => String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
// items and note are functions: a carrier lookup that finishes while the picker is open refreshes it.
function pickBox(title, items, free, note, ok) {
  const ov = document.createElement('div')
  ov.className = 'ov'
  ov.innerHTML = `<div class="pal" role="dialog" aria-modal="true" aria-label="${esc(title)}"><input id="pkq" placeholder="${esc(title)} – hledej podle názvu nebo kódu" autocomplete="off"><ul id="pkl" role="listbox"></ul><footer><span id="pkn"></span>↑↓ vybrat · Enter potvrdit · Esc zavřít</footer></div>`
  document.body.appendChild(ov)
  const qi = ov.querySelector('#pkq'), ul = ov.querySelector('#pkl')
  let sel = 0, cur = []
  const draw = () => {
    const q = qi.value.trim(), f = fold(q), own = free(q)
    // An exact code goes first ("hu" is Maďarsko, not Bhútán), then names that start with the query.
    const rank = x => (fold(x.id) === f ? 0 : fold(x.name).startsWith(f) ? 1 : 2)
    const n = note()
    ov.querySelector('#pkn').innerHTML = n ? `${esc(n)}<br>` : ''
    cur = items().filter(x => fold(`${x.id} ${x.name}`).includes(f)).sort((a, b) => rank(a) - rank(b))
    if (own !== null && !cur.some(x => x.id === own)) cur.unshift({ id: own, name: 'použít zadané číslo' })
    sel = Math.min(sel, Math.max(cur.length - 1, 0))
    ul.innerHTML = cur.map((x, n) => `<li role="option" data-i="${n}" aria-selected="${n === sel}">${esc(x.name)}<code>${esc(x.id)}</code></li>`).join('') || '<li>Nic nenalezeno</li>'
    ul.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' })
  }
  const close = () => ov.remove()
  const pick = n => { const x = cur[n]; if (!x) return; close(); ok(x.id) }
  qi.oninput = () => { sel = 0; draw() }
  ov.onkeydown = e => {
    if (e.key === 'Escape') close()
    else if (e.key === 'ArrowDown') { sel = Math.min(sel + 1, cur.length - 1); draw(); e.preventDefault() }
    else if (e.key === 'ArrowUp') { sel = Math.max(sel - 1, 0); draw(); e.preventDefault() }
    else if (e.key === 'Enter') pick(sel)
  }
  ov.onclick = e => { const li = e.target.closest('li[data-i]'); if (li) pick(+li.dataset.i); else if (e.target === ov) close() }
  ov._draw = draw
  draw()
  qi.focus()
}
export function afterRender() {
  const pre = document.getElementById('pyaml')
  if (pre && P.files[P.tab]?.doc && !P.files[P.tab].error) pre.textContent = `# ${P.files[P.tab].path.split('/').slice(-3).join('/')}\n` + P.files[P.tab].doc.toString(YAML_OPTS)
  syncProfileControls()
}
// Save state and the dry-run target follow the files and the running containers without rebuilding the form.
let loadingVersions = false
export function syncProfileControls() {
  // Tabs come first: the error screen of a broken profile has them too, just no form.
  const tabs = document.getElementById('ptabs')
  if (!tabs) return
  // A removed version without unsaved edits (e.g. right after saving them) has no tab any more: its form goes too.
  if (!tabList().includes(P.tab)) { P.tab = 'base'; invalidate(); ctx.render(); return }
  if ([...tabs.children].map(b => b.dataset.pt).join() !== tabList().join()) tabs.innerHTML = tabsHtml()
  // A version found after the editor opened is loaded here, so checks and the disk watch cover it too.
  if (!loadingVersions && ctx.S.versions.some(v => !P.files[v.tag])) {
    loadingVersions = true
    loadVersions().finally(() => { loadingVersions = false }).then(syncProfileControls)
  }
  const st = document.getElementById('pstate')
  if (!st) return
  // Running versions change with status refreshes; the carrier suggestions follow without a rebuild.
  if (document.getElementById('cnote')) { ensureCarriers(); updateCarrierUI() }
  const shown = problems(P.tab), blocking = allProblems()
  for (const el of document.querySelectorAll('[data-c]')) {
    const [id, i, k] = el.dataset.c.split(':')
    const p = shown.find(x => x.id === id && x.i === Number(i) && x.k === k)
    el.classList.toggle('bad', P.invalid.has(el.dataset.c) || !!p)
    el.title = p ? p.msg : ''
  }
  for (const ul of document.querySelectorAll('[data-perr]')) ul.innerHTML = shown.filter(p => p.id === ul.dataset.perr).map(p => `<li>Řádek ${p.i + 1}: ${esc(p.msg)}</li>`).join('')
  for (const b of document.querySelectorAll('[data-psec]')) b.classList.toggle('bad', shown.some(p => p.sec === Number(b.dataset.psec)))
  const d = dirty(), bad = P.invalid.size > 0 || blocking.length > 0
  st.className = bad || d ? 'dirty' : 'clean'
  st.textContent = P.invalid.size ? '● Oprav zvýrazněná pole' : blocking.length ? `● Oprav: ${problemLine(blocking[0])}` : d ? '● Neuložené změny' : 'Vše uloženo'
  document.querySelector('[data-psave]').disabled = !d || bad
  document.querySelector('[data-pdiscard]').disabled = !d && !P.invalid.size
  // Versions read after the view opened (right after start) get their tabs without rebuilding the form.
  checkDisk()
  showStale()
  for (const tb of document.querySelectorAll('[data-pt]')) {
    const t = tb.dataset.pt
    tb.textContent = scopeLabel(t) + (P.files[t]?.dirty ? ' ●' : '')
  }
  const sel = document.getElementById('ptarget')
  const all = ctx.S.versions.map(v => v.tag)
  const running = all.filter(t => ctx.S.cont[t] === 'running')
  // The chosen target lives in the editor state: a rebuilt form must not silently switch a destructive apply to another version.
  const want = running.includes(P.target) ? P.target : running.includes(P.tab) ? P.tab : running.includes(ctx.stack.primary(ctx.S.env)) ? ctx.stack.primary(ctx.S.env) : running[0]
  const sig = all.map(t => t + (running.includes(t) ? '+' : '-')).join()
  if (sel.dataset.sig !== sig) {
    sel.innerHTML = all.map(t => `<option value="${esc(t)}" ${running.includes(t) ? '' : 'disabled'}>${esc(t)}${running.includes(t) ? '' : ' (neběží)'}</option>`).join('')
    sel.dataset.sig = sig
  }
  if (want) { sel.value = want; P.target = want }
  sel.onchange = () => { P.target = sel.value; syncProfileControls() }
  // Configure runs one version: only its own profile counts, plus everything a save before the run would write.
  for (const b of document.querySelectorAll('[data-pdry],[data-papply]')) b.disabled = !want || P.invalid.size > 0 || (d && blocking.length > 0) || problems(want).length > 0
}
// The DOM now differs from the HTML main.js cached, so the next render must rebuild the form.
function invalidate() {
  const view = document.getElementById('view')
  if (view) view._h = null
}
function refreshLight() {
  invalidate()
  afterRender()
}

/* edits */
const fieldById = id => { const [s, f] = id.split('.').map(Number); return cfg().sections[s].fields[f] }
function convert(c, raw) {
  if (c.type === 'bool') return raw
  const t = String(raw).trim()
  if (c.type === 'number') return t === '' ? undefined : Number(t.replace(',', '.'))
  if (c.type === 'id' || c.type === 'carrier') return /^\d+$/.test(t) ? Number(t) : t
  if (c.type === 'iso') return t.toUpperCase()
  return t
}

// Returns true when the view has to be rebuilt (structure changed), false when only values changed.
export async function onProfilesClick(b) {
  const d = b.dataset
  // Invalid input is not in the document; rebuilding the form now would silently bring back the old value.
  if (P.invalid.size && d.preload === undefined && d.pdiscard === undefined) { ctx.line('✗ Nejdřív oprav zvýrazněná pole (nebo použij „Zahodit změny“).', 'e'); return false }
  if (d.psec !== undefined) {
    P.sec = Number(d.psec)
    return true
  }
  if (d.pcarriers !== undefined) {
    P.carriersFailed = ''
    P.carriersKey = ''
    return true
  }
  if (d.pt) {
    if (d.pt === P.tab) return false
    // The shown form stays bound to its tab until every file is loaded: prepareProfiles then has nothing left to wait for.
    await loadVersions()
    if (!P.files[d.pt]) await load(d.pt)
    P.tab = d.pt
    await prepareProfiles()
    return true
  }
  if (d.povr) {
    const f = fieldById(d.povr)
    const v = toJS(P.files.base.doc.getIn(f.path))
    const doc = P.files[P.tab].doc
    doc.setIn(f.path, f.type === 'text' ? scalar(doc, v ?? '') : list(doc, Array.isArray(v) ? v : []))
    touch()
    return true
  }
  if (d.preset) {
    const f = fieldById(d.preset), doc = P.files[P.tab].doc
    doc.deleteIn(f.path)
    // Drop parents the reset left empty, e.g. `locations:` with nothing under it.
    for (let i = f.path.length - 1; i > 0; i--) { const parent = doc.getIn(f.path.slice(0, i)); if (parent?.items?.length === 0) doc.deleteIn(f.path.slice(0, i)) }
    touch()
    return true
  }
  if (d.pdel) {
    const [id, i] = d.pdel.split(':')
    const f = fieldById(id)
    field(f).doc.deleteIn([...f.path, Number(i)])
    touch()
    return true
  }
  if (d.prow) {
    const f = fieldById(d.prow), { doc } = field(f)
    const seq = doc.getIn(f.path)
    // The carrier stays empty (and marked) until picked: a prefilled one would easily be a duplicate.
    const first = { number: 0, iso: '', zone: (toJS(field({ path: ZONES }).value) ?? [''])[0], carrier: '' }
    const blank = Object.fromEntries(f.cols.filter(c => !c.optional && c.type !== 'bool').map(c => [c.k, c.type in first ? first[c.type] : 'nový']))
    if (seq?.add) seq.add(row(doc, blank))
    else doc.setIn(f.path, list(doc, [blank]))
    touch()
    return true
  }
  if (d.preload !== undefined || d.pdiscard !== undefined) {
    const reload = async () => { P.files = {}; P.invalid.clear(); P.carriersFailed = ''; await prepareProfiles() }
    if (dirty()) return ctx.confirmBox('Zahodit neuložené změny?', 'Profily se znovu načtou ze souborů a všechny neuložené úpravy zmizí.', '', () => reload().then(() => { invalidate(); ctx.render() })), false
    await reload()
    // The reloaded files can be broken: the old form must not be synced against them, the render shows the new state.
    invalidate()
    return true
  }
  if (d.ppick) {
    const [id, i, k] = d.ppick.split(':'), f = fieldById(id), c = f.cols.find(x => x.k === k)
    const carrier = c.type === 'carrier', tab = P.tab
    // Without a lookup the pickup points (zpoint) stay available: they are not tied to a country.
    pickBox(carrier ? 'Vyber dopravce Zásilkovny' : 'Vyber zemi', carrier ? () => carrierList() ?? [ZPOINT] : () => COUNTRIES,
      carrier ? q => (/^\d+$/.test(q) ? q : null) : () => null, carrier ? carrierNote : () => '', value => {
        if (P.tab !== tab) { ctx.line('✗ Mezitím ses přepnul na jiné nastavení — výběr jsem nepoužil.', 'e'); return }
        const doc = field(f).doc, at = [...f.path, Number(i)], had = doc.hasIn([...at, k])
        setValue(doc, [...at, k], convert(c, value))
        // A key the row did not have yet goes before the first known column that follows it; other keys keep their order.
        if (!had) {
          const items = doc.getIn(at, true).items, pos = key => f.cols.findIndex(x => x.k === String(key?.value ?? key))
          const added = items.pop(), to = items.findIndex(it => pos(it.key) > pos(k))
          items.splice(to < 0 ? items.length : to, 0, added)
        }
        touch()
        refreshLight()
        ctx.render()
      })
    return false
  }
  if (d.pren) {
    const [id, i] = d.pren.split(':'), f = fieldById(id), from = String(field(f).value?.[i] ?? '')
    const zone = f.path.join() === ZONES.join()
    const tab = P.tab
    renameBox(zone ? `Přejmenovat zónu „${from}“` : `Upravit „${from}“`, zone ? 'Země v této zóně se přeřadí na nový název.' : '', from, to => {
      // The dialog belongs to the profile it was opened over.
      if (P.tab !== tab) return 'Mezitím ses přepnul na jiné nastavení — zavři okno a začni znovu.'
      const err = rename(f, Number(i), from, to)
      if (!err) { refreshLight(); ctx.render() }
      return err
    })
    return false
  }
  if (d.psave !== undefined) { await save(); return true }
  if (d.pdry !== undefined || d.papply !== undefined) {
    const t = document.getElementById('ptarget').value
    // configure reads the files on disk, so unsaved edits are saved first; a failed save stops the run.
    if (dirty()) {
      const saved = await save()
      syncProfileControls()
      if (!saved) { ctx.line('✗ Profil se nepodařilo uložit, configure jsem nespustil.', 'e'); return false }
    }
    if (!(await sameOnDisk(t)) || !fitsConfigure(t)) return false
    // Edits made during the save would not be on disk, and the target picked at the click must still run: else stop.
    if (dirty() || P.invalid.size) { ctx.line('✗ Během ukládání přibyly změny — configure jsem nespustil, ulož a spusť znovu.', 'e'); return false }
    if (ctx.S.cont[t] !== 'running') { ctx.line(`✗ ${t} mezitím přestala běžet — configure jsem nespustil.`, 'e'); return false }
    if (d.pdry !== undefined) { ctx.run(cfg().dryRun(t), t); return false }
    ctx.confirmBox(`Použít profil na ${t}?`, `Obchod ${esc(t)} se srovná podle profilu: ${cfg().sections.map(x => esc(x.effect.replace(/^Při použití /, ''))).join(' ')} Doporučuji nejdřív „Ukázat, co se změní“.`, '',
      // Checked again on confirm: the files could change while the dialog was open.
      async () => {
        if (dirty() || P.invalid.size) { ctx.line('✗ Profil má neuložené změny — aplikaci jsem nespustil.', 'e'); return }
        if (!(await sameOnDisk(t)) || !fitsConfigure(t)) return
        if (ctx.S.cont[t] !== 'running') { ctx.line(`✗ ${t} mezitím přestala běžet — aplikaci jsem nespustil.`, 'e'); return }
        ctx.run(cfg().apply(t), t)
      })
    return false
  }
  return false
}

export function onProfilesInput(el) {
  if (el.dataset.f) {
    const f = fieldById(el.dataset.f)
    setValue(field(f).doc, f.path, el.value)
  } else if (el.dataset.c) {
    const [id, i, k] = el.dataset.c.split(':')
    const f = fieldById(id), c = f.cols.find(x => x.k === k), { doc } = field(f)
    const v = convert(c, el.type === 'checkbox' ? el.checked : el.value)
    // A required number that is empty or not a number stays out of the YAML and blocks saving until fixed.
    const bad = c.type === 'number' && (v === undefined ? !c.optional : !Number.isFinite(v))
    el.classList.toggle('bad', bad)
    if (bad) P.invalid.add(el.dataset.c); else P.invalid.delete(el.dataset.c)
    if (!bad) {
      if (v === undefined || v === false) doc.deleteIn([...f.path, Number(i), k])
      else setValue(doc, [...f.path, Number(i), k], v)
    }
  } else return false
  touch()
  refreshLight()
  return true
}
export function onProfilesEnter(el) {
  const v = el.value.trim()
  if (!el.dataset.padd || !v) return false
  if (P.invalid.size) { ctx.line('✗ Nejdřív oprav zvýrazněná pole (nebo je zahoď přes „Zahodit změny").', 'e'); return false }
  const f = fieldById(el.dataset.padd), { doc } = field(f)
  // A second chip of the same name would make a zone rename ambiguous.
  if ((field(f).value ?? []).map(String).includes(v)) { ctx.line(`✗ „${v}“ už v seznamu je.`, 'e'); return false }
  const seq = doc.getIn(f.path)
  if (seq?.add) seq.add(scalar(doc, v))
  else doc.setIn(f.path, list(doc, [v]))
  touch()
  return true
}

function fitsConfigure(t) {
  const p = problems(t)[0]
  if (p) ctx.line(`✗ Profil pro ${t} má chybu (${problemLine(p)}) — configure jsem nespustil.`, 'e')
  return !p
}

// Renames a list value in place; a renamed zone takes its countries along, they point to it by name.
function rename(f, i, from, to) {
  if (!to || to === from) return ''
  const { doc } = field(f)
  if ((toJS(doc.getIn(f.path)) ?? []).includes(to)) return `„${to}“ už v seznamu je.`
  setValue(doc, [...f.path, i], to)
  if (f.path.join() === ZONES.join()) {
    for (const sec of cfg().sections) for (const tf of sec.fields) for (const c of tf.cols ?? []) {
      if (c.type !== 'zone') continue
      const rows = field(tf).value ?? []
      if (!rows.some(r => String(r?.[c.k]) === from)) continue
      // Countries inherited from base become this version's own, as with „Upravit jen pro…“; base stays untouched.
      if (!doc.hasIn(tf.path)) doc.setIn(tf.path, P.files.base.doc.getIn(tf.path, true).clone())
      for (const [ri, r] of rows.entries()) if (String(r?.[c.k]) === from) setValue(doc, [...tf.path, ri, c.k], to)
    }
  }
  touch()
  return ''
}
function renameBox(title, note, value, ok) {
  const ov = document.createElement('div')
  ov.className = 'ov'
  ov.innerHTML = `<div class="mod" role="dialog" aria-modal="true"><h3>${esc(title)}</h3>${note ? `<p>${esc(note)}</p>` : ''}<input id="rnv" autocomplete="off" value="${esc(value)}"><p class="meta" id="rne"></p><div class="acts"><button class="btn" type="button" data-c>Zrušit</button><button class="btn pri" type="button" data-o>Přejmenovat</button></div></div>`
  document.body.appendChild(ov)
  const input = ov.querySelector('#rnv'), close = () => ov.remove()
  const submit = () => { const err = ok(input.value.trim()); if (err) ov.querySelector('#rne').textContent = err; else close() }
  input.focus()
  input.select()
  ov.onclick = e => { if (e.target === ov || e.target.closest('[data-c]')) close(); else if (e.target.closest('[data-o]')) submit() }
  ov.onkeydown = e => { if (e.key === 'Escape') close(); else if (e.key === 'Enter' && e.target === input) submit() }
}

// Status refreshes (every few seconds) also compare the files with disk, so a change from an editor or git shows up.
let checking = false, checkedAt = 0
async function checkDisk() {
  if (checking || Date.now() - checkedAt < 3000) return
  checking = true
  checkedAt = Date.now()
  try {
    // Only profiles that still have a tab: a removed version's file is no reason to reload the others.
    for (const f of activeTabs().map(t => P.files[t])) {
      const was = f.original
      let disk
      try { disk = await readOrNull(f.path); f.readError = '' } catch (err) { f.readError = String(err); continue }
      // A save during the read changes original; this answer then describes the file before it.
      if (f.original === was) f.stale = disk !== was
    }
  } finally { checking = false }
  showStale()
}
function showStale() {
  const bar = document.getElementById('pstale')
  if (!bar) return
  const files = activeTabs().map(t => P.files[t]), stale = files.filter(f => f.stale), broken = files.filter(f => f.readError)
  const name = f => `<code>${esc(f.path.split('/').slice(-3).join('/'))}</code>`
  bar.hidden = !stale.length && !broken.length
  const html = stale.length || broken.length ? `<b>${stale.length ? `${stale.length > 1 ? 'Soubory se změnily' : 'Soubor se změnil'} mimo panel.` : 'Soubor nejde přečíst.'}</b><span>${stale.length ? `${stale.map(name).join(', ')} — editor ukazuje starší stav.` : ''}${broken.map(f => ` ${name(f)}: ${esc(f.readError)}`).join('')}${dirty() ? ' Načtením přijdeš o neuložené změny.' : ''}</span><button class="btn pri" type="button" data-preload>Načíst</button>` : ''
  if (bar._h !== html) { bar.innerHTML = html; bar._h = html }
}

// make configure reads the files on disk: they must still be what the editor shows, or the run would apply something unseen.
async function sameOnDisk(target) {
  // The target's override counts even if its tab was never opened: configure merges it in.
  if (!P.files[target]) await load(target)
  for (const f of [P.files.base, P.files[target]]) {
    if (f.error) { ctx.line(`✗ ${f.error}`, 'e'); return false }
    let disk
    try { disk = await readOrNull(f.path) } catch (err) { ctx.line(`✗ ${f.path} nejde přečíst: ${err}`, 'e'); return false }
    if (disk !== f.original) {
      ctx.line(`✗ ${f.path} se změnil mimo panel — editor ukazuje starý stav. Nejdřív ho načti (lišta nahoře), pak spusť znovu.`, 'e')
      f.stale = true
      showStale()
      return false
    }
  }
  return true
}

// Saves every changed file (base and overrides). The files depend on each other (zones in base, countries in an override),
// so nothing is written unless every loaded file is still what the editor shows. Returns whether everything is on disk now.
// One save at a time: an older one could otherwise write its snapshot over a newer one.
let saving = false
async function save() {
  if (saving) { ctx.line('✗ Ukládání už běží — počkej, až doběhne.', 'e'); return false }
  saving = true
  try { return await saveAll() } finally { saving = false }
}
async function saveAll() {
  if (P.invalid.size) return false
  await loadVersions()
  for (const f of Object.values(P.files).filter(f => f.dirty || activeTabs().some(t => P.files[t] === f))) {
    let disk
    try { disk = await readOrNull(f.path) } catch (err) { ctx.line(`✗ ${f.path} nejde přečíst: ${err} — nic jsem neuložil.`, 'e'); return false }
    if (disk !== f.original) {
      ctx.line(`✗ ${f.path} se mezitím změnil mimo panel — nic jsem neuložil. Načtení (lišta nahoře) zahodí změny a načte aktuální soubory.`, 'e')
      f.stale = true
      showStale()
      return false
    }
  }
  // Checked and serialised with nothing awaited in between, so an edit made during the reads cannot slip past the check.
  if (P.invalid.size) return false
  const p = allProblems()[0]
  if (p) { ctx.line(`✗ Profil má chybu (${problemLine(p)}) — neuložil jsem ho.`, 'e'); return false }
  const out = Object.values(P.files).filter(f => f.dirty).map(f => ({ f, text: f.doc.toString(YAML_OPTS), rev: f.rev }))
  let ok = true
  for (const { f, text, rev } of out) {
    // Checked once more right before the write: an editor could have saved the file while the others were read or written.
    const disk = await readOrNull(f.path).catch(err => ({ err }))
    if (disk !== f.original) { ctx.line(`✗ ${f.path} se právě změnil mimo panel (nebo nejde přečíst) — ten ani další soubory jsem neuložil.`, 'e'); return false }
    try {
      await ctx.api.writeText(f.path, text)
      f.original = text
      // An edit made while the write ran is not on disk yet and stays unsaved.
      f.dirty = f.rev !== rev
      ctx.line(`✓ uloženo: ${f.path}`, 'g')
      if (f.dirty) ok = false
    } catch (err) { ctx.line(`✗ ${f.path} nejde uložit: ${err} — ostatní soubory už jsem neukládal.`, 'e'); return false }
  }
  return ok
}

// Fills the carrier pickers from a running version for the countries the profile has; a new country set loads again.
// Without a running version, or when loading failed, the field stays a plain number.
const countriesOf = () => [...new Set((field({ path: ['locations', 'countries'] }).value ?? []).map(c => String(c?.iso ?? '').toLowerCase()).filter(c => /^[a-z]{2}$/.test(c)))].sort()
// The list belongs to one folder, version and country set; for any other it does not count (the field is a number).
const carrierKey = () => `${ctx.S.root}|${carrierSource()}|${countriesOf().join(',')}`
const carrierList = () => (P.carriers && P.carriersKey === carrierKey() ? P.carriers : null)
function ensureCarriers() {
  const tag = carrierSource(), key = carrierKey(), root = ctx.S.root
  if (!tag || P.carriersBusy || P.carriersKey === key || P.carriersFailed === key) return
  P.carriersBusy = true
  loadCarriers(tag, countriesOf(), root).then(got => {
    // Answers for a folder that is no longer open are dropped.
    if (root !== ctx.S.root) return
    if (got) { P.carriers = got.list; P.carriersEmpty = got.empty; P.carriersKey = key; P.carriersFailed = ''; P.carriersFrom = tag } else { P.carriers = null; P.carriersKey = ''; P.carriersFailed = key }
  }).finally(() => {
    P.carriersBusy = false
    updateCarrierUI()
    // The profile or the running versions may have changed meanwhile: look up for what is shown now.
    if (ctx.S.view === 'profiles' && usable() && cfg().sections[P.sec].fields.some(f => f.carriers)) ensureCarriers()
  })
}
function carrierSource() {
  const { S, stack } = ctx
  return S.versions.find(v => v.tag === stack.primary(S.env) && S.cont[v.tag] === 'running')?.tag ?? S.versions.find(v => S.cont[v.tag] === 'running')?.tag
}
// Puts a finished lookup into the page without rebuilding the form, so nothing being typed is lost.
// A lookup can finish while the files are being reloaded or the open one is broken: nothing to update then.
const usable = () => [P.files.base, P.files[P.tab]].every(f => f?.doc && !f.error)
function updateCarrierUI() {
  if (!usable()) return
  const note = document.getElementById('cnote')
  if (note) note.innerHTML = carrierNoteHtml()
  for (const b of document.querySelectorAll('.pick[data-ppick$=":packeta_id"]')) b.innerHTML = pickLabel('carrier', b.dataset.val)
  // An open picker follows a finished lookup; a status refresh with nothing new must not reset its scroll.
  const sig = `${carrierKey()}|${P.carriersBusy}|${P.carriersFailed}|${carrierList()?.length}`
  if (sig !== pickerSig) { pickerSig = sig; document.querySelector('.ov')?._draw?.() }
}
let pickerSig = ''

// The carrier list, or null when any country could not be listed (a partial list would hide its carriers).
// A country that came back without carriers does not fail the list, but the editor offers to load it again.
async function loadCarriers(tag, countries, root) {
  let ok = true
  const found = new Map([[ZPOINT.id, ZPOINT.name]]), empty = []
  for (const cc of countries) {
    ctx.line(`$ ${cfg().carriers(tag, cc)}`, 'p')
    const r = await ctx.api.exec(cfg().carriers(tag, cc), root, 90).catch(err => ({ out: String(err), code: -1 }))
    if (r.code !== 0) { ctx.line(`✗ ${r.out.trim().split('\n').pop() || 'make carriers selhal'}`, 'e'); ok = false; continue }
    const rows = [...r.out.matchAll(/^\s*- \[([^\]]+)\] (.*)$/gm)]
    if (!rows.length) { ctx.line(`⚠ make carriers pro ${cc.toUpperCase()} nevrátil žádného dopravce:\n${r.out.trim()}`, 'w'); empty.push(cc) }
    for (const m of rows) found.set(m[1], m[2])
  }
  return ok ? { list: [...found].map(([id, name]) => ({ id, name })), empty } : null
}

export const profilesDirty = dirty
