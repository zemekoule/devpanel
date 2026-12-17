import { parseDocument, Scalar } from 'yaml'

// Profile editor over the stack's YAML files. Edits go into the parsed document in place, so comments, order
// and the flow style of rows survive a save; only the touched values change.
const YAML_OPTS = { lineWidth: 0 }
const MODES = {
  exact: ['x', 'Přesná sada — co tu není, se smaže'],
  additive: ['a', 'Aditivní — nic se nemaže'],
  upsert: ['t', 'Podle e-mailu — adresy jsou přesná sada'],
}

let ctx = null
const P = { tab: 'base', files: {}, carriers: [], loadedRoot: '' }

export function initProfiles(c) { ctx = c }

const cfg = () => ctx.stack.profiles
const fileOf = tab => `${ctx.S.root}/${cfg().dir}/${tab === 'base' ? cfg().base : cfg().override(tab)}`
const dirty = () => Object.values(P.files).some(f => f.dirty)

async function load(tab) {
  const path = fileOf(tab)
  let text = null
  try { text = await ctx.api.readText(path) } catch { /* an override file is optional */ }
  P.files[tab] = { path, original: text, doc: parseDocument(text ?? ''), dirty: false }
}

// Loads what the current tab needs; call before rendering the view.
export async function prepareProfiles() {
  if (P.loadedRoot !== ctx.S.root) { P.files = {}; P.carriers = []; P.tab = 'base'; P.loadedRoot = ctx.S.root }
  if (P.tab !== 'base' && !ctx.S.versions.some(v => v.tag === P.tab)) P.tab = 'base'
  if (!P.files.base) await load('base')
  if (P.tab !== 'base' && !P.files[P.tab]) await load(P.tab)
}

/* values */
const toJS = node => (node && typeof node.toJSON === 'function' ? node.toJSON() : node)
function field(f) {
  const base = P.files.base.doc, over = P.tab === 'base' ? null : P.files[P.tab].doc
  const own = !over || over.hasIn(f.path)
  const src = over && own ? over : base
  return { own, value: toJS(src.getIn(f.path)), doc: P.tab === 'base' ? base : over }
}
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
function touch() { P.files[P.tab].dirty = true }

/* render */
const esc = s => ctx.esc(s)
export function profilesView() {
  const { S } = ctx
  const tabs = ['base', ...S.versions.map(v => v.tag)]
  let h = `<div class="tabs" role="tablist">${tabs.map(t => `<button type="button" role="tab" data-pt="${esc(t)}" aria-selected="${t === P.tab}">${t === 'base' ? 'Společný (base.yml)' : esc(t) + '.yml'}</button>`).join('')}</div>`
  h += '<div class="pf"><div>'
  for (const [si, sec] of cfg().sections.entries()) {
    const m = MODES[sec.mode]
    h += `<div class="ps"><div class="psh"><h4>${esc(sec.title)}</h4>${m ? `<span class="pill ${m[0]}">${m[1]}</span>` : ''}</div><p class="help">${esc(sec.help)}</p>`
    for (const [fi, f] of sec.fields.entries()) h += fieldView(f, `${si}.${fi}`)
    h += '</div>'
  }
  const running = S.versions.filter(v => S.cont[v.tag] === 'running')
  const target = P.tab !== 'base' ? P.tab : ctx.stack.primary(S.env)
  h += `<div class="save"><span class="${dirty() ? 'dirty' : 'clean'}">${dirty() ? '● Neuložené změny' : 'Uloženo'}</span>
   <button class="btn" type="button" data-preload>Načíst znovu</button><button class="btn pri" type="button" data-psave ${dirty() ? '' : 'disabled'}>Uložit</button>
   <select id="ptarget" class="btn" aria-label="Cílová verze">${running.map(v => `<option ${v.tag === target ? 'selected' : ''}>${esc(v.tag)}</option>`).join('')}</select>
   <button class="btn" type="button" data-pdry ${dirty() || !running.length ? 'disabled' : ''}>Zkusit nanečisto</button><button class="btn red" type="button" data-papply ${dirty() || !running.length ? 'disabled' : ''}>Aplikovat</button></div>`
  h += `</div><div><pre class="yaml" id="pyaml"></pre></div></div>`
  h += `<datalist id="carrier-list">${P.carriers.map(c => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join('')}</datalist>`
  return h
}
function fieldView(f, id) {
  const { own, value } = field(f)
  const ro = !own
  const head = `<div class="fh">${f.label ? `<span class="fl">${esc(f.label)}</span>` : ''}${P.tab === 'base' ? '' : ro
    ? `<span class="meta">zděděno z base</span><button class="btn" type="button" data-povr="${id}">Přepsat pro ${esc(P.tab)}</button>`
    : `<span class="pill t">přepsáno</span><button class="btn ghost" type="button" data-preset="${id}">Vrátit na base</button>`}</div>`
  const dis = ro ? 'disabled' : ''
  let body = ''
  if (f.type === 'text') body = `<input class="pin" data-f="${id}" value="${esc(value ?? '')}" ${dis} aria-label="${esc(f.label)}">`
  if (f.type === 'chips') {
    body = `<div class="chips">${(value ?? []).map((c, i) => `<span class="chip">${esc(c)}${ro ? '' : `<button type="button" aria-label="Odebrat" data-pdel="${id}:${i}">×</button>`}</span>`).join('')}${ro ? '' : `<input data-padd="${id}" placeholder="${esc(f.placeholder || '+ přidat, Enter')}">`}</div>`
  }
  if (f.type === 'table') {
    const zones = toJS(field({ path: ['locations', 'zones'] }).value) ?? []
    body = `<div class="scroll"><table class="tb"><thead><tr>${f.cols.map(c => `<th${c.w ? ` style="width:${c.w}px"` : ''}>${esc(c.label)}</th>`).join('')}<th style="width:34px"></th></tr></thead><tbody>` +
      (value ?? []).map((r, i) => `<tr>${f.cols.map(c => `<td>${cell(c, r?.[c.k], `${id}:${i}:${c.k}`, dis, zones)}</td>`).join('')}<td>${ro ? '' : `<button class="x" type="button" aria-label="Odebrat řádek" data-pdel="${id}:${i}">×</button>`}</td></tr>`).join('') +
      `</tbody></table></div>${ro ? '' : `<button class="add" type="button" data-prow="${id}">+ Přidat řádek</button>`}` +
      (f.carriers && !ro ? ` <button class="add" type="button" data-pcarriers>Načíst dopravce z modulu</button>${P.carriers.length ? ` <span class="meta">${P.carriers.length} dopravců v nabídce</span>` : ''}` : '')
  }
  return `<div class="pfield">${head}${body}</div>`
}
function cell(c, v, key, dis, zones) {
  if (c.type === 'bool') return `<input type="checkbox" data-c="${key}" ${v ? 'checked' : ''} ${dis} aria-label="${esc(c.label)}">`
  if (c.type === 'zone') {
    const opts = zones.includes(v) || v === undefined ? zones : [v, ...zones]
    return `<select data-c="${key}" ${dis} aria-label="${esc(c.label)}">${opts.map(z => `<option ${z === v ? 'selected' : ''}>${esc(z)}</option>`).join('')}</select>`
  }
  const attrs = c.type === 'number' ? 'inputmode="decimal"' : c.type === 'iso' ? 'maxlength="2"' : ''
  return `<input data-c="${key}" value="${esc(v ?? '')}" ${attrs} ${c.list ? `list="${c.list}"` : ''} ${c.optional ? 'placeholder="—"' : ''} ${dis} aria-label="${esc(c.label)}">`
}
export function afterRender() {
  const pre = document.getElementById('pyaml')
  if (pre && P.files[P.tab]) pre.textContent = `# ${P.files[P.tab].path.split('/').slice(-3).join('/')}\n` + P.files[P.tab].doc.toString(YAML_OPTS)
}
function refreshLight() {
  afterRender()
  const st = document.querySelector('.save span')
  if (st) { st.className = 'dirty'; st.textContent = '● Neuložené změny' }
  document.querySelector('[data-psave]')?.removeAttribute('disabled')
  for (const b of document.querySelectorAll('[data-pdry],[data-papply]')) b.disabled = true
}

/* edits */
const fieldById = id => { const [s, f] = id.split('.').map(Number); return cfg().sections[s].fields[f] }
function convert(c, raw) {
  if (c.type === 'bool') return raw
  const t = String(raw).trim()
  if (c.type === 'number') return t === '' ? undefined : Number(t.replace(',', '.'))
  if (c.type === 'id') return /^\d+$/.test(t) ? Number(t) : t
  if (c.type === 'iso') return t.toUpperCase()
  return t
}

// Returns true when the view has to be rebuilt (structure changed), false when only values changed.
export async function onProfilesClick(b) {
  const d = b.dataset
  if (d.pt) {
    if (d.pt === P.tab) return false
    P.tab = d.pt
    await prepareProfiles()
    return true
  }
  if (d.povr) {
    const f = fieldById(d.povr)
    P.files[P.tab].doc.setIn(f.path, list2(P.files[P.tab].doc, toJS(P.files.base.doc.getIn(f.path))))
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
    const blank = Object.fromEntries(f.cols.filter(c => !c.optional && c.type !== 'bool').map(c => [c.k, c.type === 'number' ? 0 : c.type === 'zone' ? (toJS(field({ path: ['locations', 'zones'] }).value) ?? [''])[0] : 'nový']))
    if (seq?.add) seq.add(row(doc, blank))
    else doc.setIn(f.path, list(doc, [blank]))
    touch()
    return true
  }
  if (d.pcarriers !== undefined) { await loadCarriers(); return true }
  if (d.preload !== undefined) {
    if (dirty()) return ctx.confirmBox('Zahodit neuložené změny?', 'Načte profily znovu z disku.', '', async () => { P.files = {}; await prepareProfiles(); ctx.render() }), false
    P.files = {}
    await prepareProfiles()
    return true
  }
  if (d.psave !== undefined) { await save(); return true }
  if (d.pdry !== undefined) { ctx.run(cfg().dryRun(document.getElementById('ptarget').value), document.getElementById('ptarget').value); return false }
  if (d.papply !== undefined) {
    const t = document.getElementById('ptarget').value
    const exact = cfg().sections.filter(s => s.mode === 'exact').map(s => s.title.toLowerCase()).join(', ')
    ctx.confirmBox(`Aplikovat profil na ${t}?`, `Sekce s přesnou sadou (${esc(exact)}) v ${esc(t)} smažou nebo deaktivují vše, co v profilu není — třeba demo produkty a ostatní země. Doporučuji nejdřív „Zkusit nanečisto".`, '', () => ctx.run(cfg().apply(t), t))
    return false
  }
  return false
}
const list2 = (doc, v) => (Array.isArray(v) ? list(doc, v) : scalar(doc, v ?? ''))

export function onProfilesInput(el) {
  if (el.dataset.f) {
    const f = fieldById(el.dataset.f)
    field(f).doc.setIn(f.path, scalar(field(f).doc, el.value))
  } else if (el.dataset.c) {
    const [id, i, k] = el.dataset.c.split(':')
    const f = fieldById(id), c = f.cols.find(x => x.k === k), { doc } = field(f)
    const v = convert(c, el.type === 'checkbox' ? el.checked : el.value)
    if (v === undefined || v === false || (typeof v === 'number' && Number.isNaN(v))) doc.deleteIn([...f.path, Number(i), k])
    else doc.setIn([...f.path, Number(i), k], scalar(doc, v))
  } else return false
  touch()
  refreshLight()
  return true
}
export function onProfilesEnter(el) {
  const v = el.value.trim()
  if (!el.dataset.padd || !v) return false
  const f = fieldById(el.dataset.padd), { doc } = field(f)
  const seq = doc.getIn(f.path)
  if (seq?.add) seq.add(scalar(doc, v))
  else doc.setIn(f.path, list(doc, [v]))
  touch()
  return true
}

async function save() {
  const f = P.files[P.tab]
  let disk = null
  try { disk = await ctx.api.readText(f.path) } catch { /* not created yet */ }
  if (disk !== f.original) {
    ctx.line(`✗ ${f.path} se mezitím změnil mimo panel — změny jsem neuložil. „Načíst znovu" je zahodí a načte aktuální soubor.`, 'e')
    return
  }
  const text = f.doc.toString(YAML_OPTS)
  try {
    await ctx.api.writeText(f.path, text)
    f.original = text
    f.dirty = false
    ctx.line(`✓ uloženo: ${f.path}`, 'g')
  } catch (err) { ctx.line(`✗ ${f.path} nejde uložit: ${err}`, 'e') }
}

async function loadCarriers() {
  const { S, stack } = ctx
  const tag = S.versions.find(v => v.tag === stack.primary(S.env) && S.cont[v.tag] === 'running')?.tag ?? S.versions.find(v => S.cont[v.tag] === 'running')?.tag
  if (!tag) { ctx.line('✗ Dopravce vypíše jen běžící verze — žádná neběží.', 'e'); return }
  const countries = [...new Set((field({ path: ['locations', 'countries'] }).value ?? []).map(c => String(c?.iso ?? '').toLowerCase()).filter(c => /^[a-z]{2}$/.test(c)))]
  const found = new Map([['zpoint', 'Zásilkovna výdejní místa (všechny země)']])
  for (const cc of countries) {
    ctx.line(`$ ${cfg().carriers(tag, cc)}`, 'p')
    const r = await ctx.api.exec(cfg().carriers(tag, cc), S.root, 90).catch(err => ({ out: String(err), code: -1 }))
    if (r.code !== 0) { ctx.line(`✗ ${r.out.trim().split('\n').pop() || 'make carriers selhal'}`, 'e'); continue }
    for (const m of r.out.matchAll(/^\s*- \[([^\]]+)\] (.*)$/gm)) found.set(m[1], m[2])
  }
  P.carriers = [...found].map(([id, name]) => ({ id, name }))
  ctx.line(`✓ ${P.carriers.length} dopravců v nabídce pole packeta_id`, 'g')
}

export const profilesDirty = dirty
