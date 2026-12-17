import { parseDocument, Scalar, isScalar, isSeq, isMap } from 'yaml'

// Profile editor over the stack's YAML files. Edits go into the parsed document in place, so comments, order
// and the flow style of rows survive a save; only the touched values change.
const YAML_OPTS = { lineWidth: 0 }
const MODES = {
  exact: ['x', 'Přesná sada — co tu není, se smaže'],
  additive: ['a', 'Aditivní — nic se nemaže'],
  upsert: ['t', 'Podle e-mailu — adresy jsou přesná sada'],
}

let ctx = null
const P = { tab: 'base', files: {}, carriers: [], loadedRoot: '', invalid: new Set(), target: '' }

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
  const path = fileOf(tab)
  const f = { path, original: null, doc: null, dirty: false, rev: 0, error: '' }
  try {
    f.original = await readOrNull(path)
    f.doc = parseDocument(f.original ?? '')
    if (f.doc.errors.length) f.error = `${path} není platný YAML: ${f.doc.errors[0].message}`
    else f.error = shapeError(f.doc, path)
  } catch (err) { f.error = `${path} nejde přečíst: ${err}` }
  P.files[tab] = f
}

// Loads what the current tab needs; call before rendering the view.
export async function prepareProfiles() {
  if (P.loadedRoot !== ctx.S.root) { P.files = {}; P.carriers = []; P.tab = 'base'; P.loadedRoot = ctx.S.root; P.invalid.clear() }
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
  if (n.type === Scalar.PLAIN && typeof v === 'string' && !/^[A-Za-z_][\w.-]*$/.test(v)) n.type = Scalar.QUOTE_DOUBLE
}
function touch() { const f = P.files[P.tab]; f.dirty = true; f.rev++ }

/* render */
const esc = s => ctx.esc(s)
export function profilesView() {
  const { S } = ctx
  // Leaving the view drops what was typed but invalid (it never reached the document); say so instead of hiding it.
  if (P.invalid.size) { P.invalid.clear(); ctx.line('⚠ Neplatné hodnoty z formuláře profilů jsem zahodil, pole ukazují poslední platnou hodnotu.', 'w') }
  // The form is rebuilt from the documents, which never hold invalid input, so no field is invalid afterwards.
  const tabs = ['base', ...S.versions.map(v => v.tag)]
  let h = `<div class="tabs" role="tablist">${tabs.map(t => `<button type="button" role="tab" data-pt="${esc(t)}" aria-selected="${t === P.tab}">${t === 'base' ? 'Společný (base.yml)' : esc(t) + '.yml'}${P.files[t]?.dirty ? ' ●' : ''}</button>`).join('')}</div>`
  const broken = [P.files.base, P.files[P.tab]].find(f => f?.error)
  if (broken) return h + `<div class="alert"><b>Profil nejde upravit.</b><span>${esc(broken.error)}</span><button class="btn" type="button" data-preload>Načíst znovu</button></div>`
  h += '<div class="pf"><div>'
  for (const [si, sec] of cfg().sections.entries()) {
    const m = MODES[sec.mode]
    h += `<div class="ps"><div class="psh"><h4>${esc(sec.title)}</h4>${m ? `<span class="pill ${m[0]}">${m[1]}</span>` : ''}</div><p class="help">${esc(sec.help)}</p>`
    for (const [fi, f] of sec.fields.entries()) h += fieldView(f, `${si}.${fi}`)
    h += '</div>'
  }
  h += `<div class="save"><span id="pstate"></span>
   <button class="btn" type="button" data-preload>Načíst znovu</button><button class="btn pri" type="button" data-psave>Uložit</button>
   <select id="ptarget" class="btn" aria-label="Cílová verze"></select>
   <button class="btn" type="button" data-pdry>Zkusit nanečisto</button><button class="btn red" type="button" data-papply>Aplikovat</button></div>`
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
  if (pre && P.files[P.tab]?.doc && !P.files[P.tab].error) pre.textContent = `# ${P.files[P.tab].path.split('/').slice(-3).join('/')}\n` + P.files[P.tab].doc.toString(YAML_OPTS)
  syncProfileControls()
}
// Save state and the dry-run target follow the files and the running containers without rebuilding the form.
export function syncProfileControls() {
  const st = document.getElementById('pstate')
  if (!st) return
  const d = dirty(), bad = P.invalid.size > 0
  st.className = bad || d ? 'dirty' : 'clean'
  st.textContent = bad ? '● Oprav zvýrazněná pole' : d ? '● Neuložené změny — Nanečisto i Aplikovat je nejdřív uloží' : 'Uloženo'
  document.querySelector('[data-psave]').disabled = !d || bad
  for (const tb of document.querySelectorAll('[data-pt]')) {
    const t = tb.dataset.pt
    tb.textContent = (t === 'base' ? 'Společný (base.yml)' : t + '.yml') + (P.files[t]?.dirty ? ' ●' : '')
  }
  const sel = document.getElementById('ptarget')
  const running = ctx.S.versions.filter(v => ctx.S.cont[v.tag] === 'running').map(v => v.tag)
  // The chosen target lives in the editor state: a rebuilt form must not silently switch a destructive apply to another version.
  const want = running.includes(P.target) ? P.target : running.includes(P.tab) ? P.tab : ctx.stack.primary(ctx.S.env)
  if ([...sel.options].map(o => o.value).join() !== running.join()) sel.innerHTML = running.map(t => `<option>${esc(t)}</option>`).join('')
  if (running.includes(want)) { sel.value = want; P.target = want }
  sel.onchange = () => { P.target = sel.value }
  for (const b of document.querySelectorAll('[data-pdry],[data-papply]')) b.disabled = bad || !running.length
}
function refreshLight() {
  // The DOM now differs from the HTML main.js cached, so the next render must rebuild the form.
  const view = document.getElementById('view')
  if (view) view._h = null
  afterRender()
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
  // Invalid input is not in the document; rebuilding the form now would silently bring back the old value.
  if (P.invalid.size && d.preload === undefined) { ctx.line('✗ Nejdřív oprav zvýrazněná pole (nebo je zahoď přes „Načíst znovu").', 'e'); return false }
  if (d.pt) {
    if (d.pt === P.tab) return false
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
    const blank = Object.fromEntries(f.cols.filter(c => !c.optional && c.type !== 'bool').map(c => [c.k, c.type === 'number' ? 0 : c.type === 'zone' ? (toJS(field({ path: ['locations', 'zones'] }).value) ?? [''])[0] : 'nový']))
    if (seq?.add) seq.add(row(doc, blank))
    else doc.setIn(f.path, list(doc, [blank]))
    touch()
    return true
  }
  if (d.pcarriers !== undefined) { await loadCarriers(); return true }
  if (d.preload !== undefined) {
    const reload = async () => { P.files = {}; P.invalid.clear(); await prepareProfiles() }
    if (dirty()) return ctx.confirmBox('Zahodit neuložené změny?', 'Načte profily znovu z disku.', '', () => reload().then(() => { refreshLight(); ctx.render() })), false
    await reload()
    refreshLight()
    return true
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
    if (!(await sameOnDisk(t))) return false
    // Edits made during the save would not be on disk, and the target picked at the click must still run: else stop.
    if (dirty() || P.invalid.size) { ctx.line('✗ Během ukládání přibyly změny — configure jsem nespustil, ulož a spusť znovu.', 'e'); return false }
    if (ctx.S.cont[t] !== 'running') { ctx.line(`✗ ${t} mezitím přestala běžet — configure jsem nespustil.`, 'e'); return false }
    if (d.pdry !== undefined) { ctx.run(cfg().dryRun(t), t); return false }
    const exact = cfg().sections.filter(s => s.mode === 'exact').map(s => s.title.toLowerCase()).join(', ')
    ctx.confirmBox(`Aplikovat profil na ${t}?`, `Sekce s přesnou sadou (${esc(exact)}) v ${esc(t)} smažou nebo deaktivují vše, co v profilu není — třeba demo produkty a ostatní země. Doporučuji nejdřív „Zkusit nanečisto".`, '',
      // Checked again on confirm: the files could change while the dialog was open.
      async () => {
        if (dirty() || P.invalid.size) { ctx.line('✗ Profil má neuložené změny — aplikaci jsem nespustil.', 'e'); return }
        if (!(await sameOnDisk(t))) return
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
  if (P.invalid.size) { ctx.line('✗ Nejdřív oprav zvýrazněná pole (nebo je zahoď přes „Načíst znovu").', 'e'); return false }
  const f = fieldById(el.dataset.padd), { doc } = field(f)
  const seq = doc.getIn(f.path)
  if (seq?.add) seq.add(scalar(doc, v))
  else doc.setIn(f.path, list(doc, [v]))
  touch()
  return true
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
      ctx.line(`✗ ${f.path} se změnil mimo panel — editor ukazuje starý stav. Nejdřív „Načíst znovu", pak spusť znovu.`, 'e')
      return false
    }
  }
  return true
}

// Saves every changed file (base and overrides), each only if nobody changed it on disk since it was loaded.
// Returns whether everything is on disk now.
async function save() {
  if (P.invalid.size) return false
  let ok = true
  for (const f of Object.values(P.files).filter(x => x.dirty)) {
    let disk
    try { disk = await readOrNull(f.path) } catch (err) { ctx.line(`✗ ${f.path} nejde přečíst: ${err} — neuložil jsem ho.`, 'e'); ok = false; continue }
    if (disk !== f.original) {
      ctx.line(`✗ ${f.path} se mezitím změnil mimo panel — změny jsem neuložil. „Načíst znovu" je zahodí a načte aktuální soubor.`, 'e')
      ok = false
      continue
    }
    const text = f.doc.toString(YAML_OPTS), rev = f.rev
    try {
      await ctx.api.writeText(f.path, text)
      f.original = text
      // An edit made while the write ran is not on disk yet and stays unsaved.
      f.dirty = f.rev !== rev
      ctx.line(`✓ uloženo: ${f.path}`, 'g')
      if (f.dirty) ok = false
    } catch (err) { ctx.line(`✗ ${f.path} nejde uložit: ${err}`, 'e'); ok = false }
  }
  return ok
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
