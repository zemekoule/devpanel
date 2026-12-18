import { listen } from '@tauri-apps/api/event'
import { api, inApp } from './api.js'
import { STACKS } from './stacks.js'
import { updateTray } from './tray.js'
import { initProfiles, prepareProfiles, profilesView, afterRender, syncProfileControls, profilesDirty, onProfilesClick, onProfilesInput, onProfilesEnter } from './profiles.js'

const stack = STACKS[0]
const $ = s => document.querySelector(s)
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
const q = s => "'" + String(s).replace(/'/g, "'\\''") + "'"
const ansi = s => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\r(?!\n)/g, '\n')
const store = {
  get(k) { try { return localStorage.getItem(k) } catch { return null } },
  set(k, v) { try { localStorage.setItem(k, v) } catch { /* per-viewer convenience only */ } },
}
const ICONS = {
  grid: '<path d="M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z"/>',
  term: '<path d="M4 5h16v14H4z"/><path d="m8 10 3 2-3 2M13 15h3"/>',
  box: '<path d="M12 3 4 7v10l8 4 8-4V7z"/><path d="m4 7 8 4 8-4M12 11v10"/>',
  sliders: '<path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/>',
}
const ico = k => `<svg class="ico" viewBox="0 0 24 24">${ICONS[k]}</svg>`
const rootKey = 'devpanel.root.' + stack.id

const S = { running: 0, ok: false, instRoot: '', view: 'overview', filter: '', root: '', env: {}, versions: [], vstate: {}, docker: null, cont: {}, traefik: null, inst: [], updated: null, busy: {}, procs: {}, err: '' }
const mk = (m, tag, extra) => 'make ' + m + (tag ? ` ${stack.param}=${tag}` : '') + (extra || '')

/* console */
// Streamed output arrives in arbitrary chunks, so it is appended as is; own messages start on a fresh line.
// The console keeps the last MAX_CHUNKS pieces and scrolls once per frame, so a long session stays light.
const MAX_CHUNKS = 4000
let atLineStart = true, scrollQueued = false
function write(t, cls) {
  const pre = $('#cout')
  if (!pre || !t) return
  const s = document.createElement('span')
  if (cls) s.className = cls
  s.textContent = t
  pre.appendChild(s)
  while (pre.childElementCount > MAX_CHUNKS) pre.firstElementChild.remove()
  atLineStart = t.endsWith('\n')
  if (!scrollQueued) {
    scrollQueued = true
    requestAnimationFrame(() => { scrollQueued = false; pre.scrollTop = pre.scrollHeight })
  }
}
function line(t, cls) {
  write((atLineStart ? '' : '\n') + (t.endsWith('\n') ? t : t + '\n'), cls)
}
// Every command goes through here or inTerminal: no stack, no command; one command per version at a time.
// ALL = an operation on the whole stack (down-all, shared services); it excludes every other operation and vice versa.
const ALL = '*'
function guard(key) {
  if (!S.ok) { line('✗ Složka dev-stacku není platná — příkaz jsem nespustil.', 'e'); return false }
  const clash = key === ALL ? S.running > 0 : S.busy[ALL] || (key && S.busy[key])
  if (clash) {
    line(key === ALL ? '✗ Běží jiný příkaz — operace pro celý stack počká, až doběhne.'
      : S.busy[ALL] ? '✗ Běží operace pro celý stack — počkej, až doběhne.' : `✗ Pro ${key} už běží jiný příkaz — počkej, až doběhne.`, 'e')
    return false
  }
  return true
}
function run(cmd, key) {
  if (!guard(key)) return
  $('#con').dataset.min = 'false'
  line('$ ' + cmd, 'p')
  const t = track(cmd, key)
  api.spawn(cmd, S.root, key, chunk => write(ansi(chunk)), t.done)
    .then(t.started)
    .catch(err => t.done(null, err))
  render(false)
}
// Counted before the process exists, so a second click cannot slip in while spawn is on its way.
function track(cmd, key) {
  S.running++
  if (key) S.busy[key] = true
  let id = null, finished = false
  return {
    // A very short command can finish (events delivered) before spawn resolves; then it never gets a stop button.
    started(pid) { id = pid; if (!finished) { S.procs[id] = cmd; drawRuns() } },
    done(code, err) {
      finished = true
      if (id) delete S.procs[id]
      S.running--
      if (key) delete S.busy[key]
      line(err ? '✗ ' + err : code === 0 ? '✓ hotovo' : code === null ? '✗ přerušeno' : `✗ skončilo s kódem ${code}`, !err && code === 0 ? 'g' : 'e')
      drawRuns()
      refresh()
    },
  }
}
// After a reload of the page, commands started before it still run in Rust: take over their output, locks and stop buttons.
async function adopt() {
  for (const p of await api.listProcs().catch(() => [])) {
    if (p.id in S.procs) continue
    line(`$ ${p.cmd} (běží z dřívějška)`, 'p')
    const t = track(p.cmd, p.key ?? null)
    t.started(p.id)
    api.attach(p.id, chunk => write(ansi(chunk)), t.done)
  }
}
function drawRuns() {
  $('#runs').innerHTML = Object.entries(S.procs).map(([id, cmd]) =>
    `<span class="run">${esc(cmd.length > 48 ? cmd.slice(0, 46) + '…' : cmd)}<button type="button" data-kill="${id}" aria-label="Zastavit">■</button></span>`).join('')
}
// What runs in Terminal is out of the panel's sight, so it cannot hold a lock; it only must not start into a running operation.
function inTerminal(cmd, key) {
  if (!guard(key)) return
  line('$ ' + cmd, 'p')
  line('↗ interaktivní — otevírám v Terminálu', 'w')
  api.terminal(S.root, cmd).catch(err => line('✗ ' + err, 'e'))
}

/* state */
async function loadStatic() {
  const root = S.root
  const envTxt = await api.readText(root + '/.env').catch(() => '')
  const env = Object.fromEntries(envTxt.split('\n').map(l => l.match(/^([A-Z0-9_]+)=(.*)$/)).filter(Boolean)
    .map(m => [m[1], m[2].replace(/^["']|["']$/g, '')]))
  const versions = await stack.versions(api, root)
  // bin/instance keeps instances in the main checkout even when the stack is opened from a worktree.
  const g = await api.exec('git rev-parse --path-format=absolute --git-common-dir', root, 5).catch(() => ({ code: 1 }))
  const common = g.code === 0 ? g.out.trim().split('\n').pop() : ''
  // Not a git checkout at all: instances live right here. Git failing otherwise (timeout…) leaves it unknown ('').
  const instRoot = common.endsWith('/.git') ? common.slice(0, -5) : /not a git repository/.test(g.out || '') ? root : ''
  // The stack folder changed meanwhile: this read belongs to another checkout.
  if (root !== S.root) return
  Object.assign(S, { env, versions, instRoot })
}
const STATUS = `command -v docker >/dev/null || { echo __NO_CLI__; exit 0; }
docker info --format '{{.ServerVersion}}' >/dev/null 2>&1 || { echo __DOCKER_DOWN__; exit 0; }
docker ps -a --format '{{.Names}}\t{{.State}}' || { echo __PS_FAILED__; exit 0; }
echo __PORT__; docker port dev_traefik 80 2>/dev/null
echo __PORT443__; docker port dev_traefik 443 2>/dev/null
echo __NET__; docker inspect -f '{{range $n, $_ := .NetworkSettings.Networks}}{{$n}} {{end}}' dev_traefik 2>/dev/null; true`
// One status probe at a time: a slow Docker must not pile up shells or let an older answer win.
// A refresh asked for during a probe runs once more after it: that probe may have sampled Docker before the change.
let inFlight = null, again = false
function refresh() {
  if (inFlight) { again = true; return inFlight }
  inFlight = probe().finally(() => {
    inFlight = null
    if (again) { again = false; refresh() }
  })
  return inFlight
}
async function probe() {
  if (!S.ok) return
  const root = S.root, versions = S.versions, instRoot = S.instRoot
  const r = await api.exec(STATUS, root, 15).catch(err => ({ out: String(err), code: -1 }))
  const n = { docker: null, err: '', cont: {}, traefik: null, vstate: {} }
  if (r.code === null) n.err = 'Docker neodpověděl do 15 s.'
  else if (r.out.includes('__NO_CLI__')) n.err = 'Příkaz docker není v PATH login shellu (/bin/zsh -l).'
  else if (r.out.includes('__DOCKER_DOWN__')) n.docker = false
  else if (r.out.includes('__PS_FAILED__')) n.err = 'docker ps skončil chybou: ' + (r.out.split('__PS_FAILED__')[0].trim().split('\n').pop() || '?')
  else if (!r.out.includes('__PORT__')) n.err = r.out.trim().split('\n').pop() || 'neznámá chyba'
  else {
    n.docker = true
    const [ps, rest] = r.out.split('__PORT__')
    const [ports, net] = (rest || '').split('__NET__')
    const [port, port443] = ports.split('__PORT443__')
    n.cont = Object.fromEntries(ps.trim().split('\n').filter(Boolean).map(l => l.split('\t')))
    n.traefik = n.cont.dev_traefik !== 'running' ? 'down' : !port.trim() ? 'noport' : !(port443 || '').trim() ? 'noport443' : !/\bdev_shared\b/.test(net || '') ? 'nonet' : 'ok'
  }
  for (const v of versions) n.vstate[v.tag] = await stack.versionState(api, root, v.tag)
  const inst = await api.listDir((instRoot || root) + '/instances').catch(() => [])
  // Names end up in make command lines; the stack itself only creates [a-z0-9] tags.
  n.inst = inst.filter(e => e.is_dir && /^[a-z0-9]+$/.test(e.name)).map(e => e.name)
  // The stack folder changed while this probe ran: its answer describes another checkout.
  if (root !== S.root || !S.ok) return
  Object.assign(S, n)
  S.updated = new Date()
  render(false)
  // Menu bar actions are bound to this checkout; after a folder change they refuse until the new menu replaces them.
  const current = t => {
    if (root === S.root && S.versions.some(v => v.tag === t)) return true
    line('✗ Menu bar ukazuje starý stav — zkus to znovu za chvíli.', 'e')
    return false
  }
  if (inApp) updateTray(stack, S, { start: t => current(t) && run(mk('up', t), t), stop: t => current(t) && run(mk('down', t), t), open: url => api.openUrl(url) })
    .catch(err => line('✗ menu bar: ' + err, 'e'))
}

/* render */
function shell() {
  $('#root').innerHTML = `<div class="app">
 <aside class="side">
  <div><div class="sh">Stacky</div><nav class="nav" id="stacks"></nav></div>
  <div><div class="sh">${esc(stack.name)}</div><nav class="nav" id="nav"></nav></div>
  <div class="foot"><div><div class="sh">Sdílené služby</div><div class="svc" id="svc"></div></div>
   <div><button class="link" type="button" id="settings">Nastavení</button></div></div>
 </aside>
 <div class="main">
  <div class="bar"><h2 id="vt"></h2><span class="upd" id="upd"></span><button class="btn ghost" type="button" id="reload" aria-label="Obnovit">↻</button><button class="kbtn" id="kopen" type="button">Hledat příkaz <kbd>⌘K</kbd></button></div>
  <div class="view" id="view"></div>
  <div class="con" id="con" data-min="false"><header><b>Konzole</b><span id="runs"></span><span class="sp"></span><button type="button" id="cclr">Vymazat</button><button type="button" id="cmin">Skrýt</button></header><pre id="cout"></pre></div>
 </div></div>`
}
const put = (el, html) => { if (el && el._h !== html) { el.innerHTML = html; el._h = html } }
function render(full = true) {
  if (!$('#view')) return
  const on = S.versions.filter(v => S.cont[v.tag] === 'running').length
  put($('#stacks'), STACKS.map(s => `<button type="button" aria-current="${s === stack}">${ico('box')}${esc(s.name)}<span class="cnt">${S.docker ? on + ' běží' : ''}</span></button>`).join(''))
  put($('#nav'), [['overview', 'Přehled', 'grid'], ['commands', 'Příkazy', 'term'], ['profiles', 'Profily', 'sliders']].map(n => `<button type="button" data-v="${n[0]}" aria-current="${S.view === n[0]}">${ico(n[2])}${n[1]}</button>`).join(''))
  put($('#svc'), stack.shared.map(x => {
    const st = S.cont[x.c]
    const bad = x.traefik && st === 'running' && S.traefik !== 'ok'
    const label = x.url && st === 'running' ? `<a href="${x.url}">${esc(x.n)}</a>` : esc(x.n)
    return `<div><i class="dot ${st === 'running' ? (bad ? 'bad' : 'on') : ''}"></i>${label}${x.note ? ' ' + esc(x.note) : ''}${bad ? ' <b style="color:var(--acc-ink)">rozbitý</b>' : ''}</div>`
  }).join(''))
  $('#vt').textContent = stack.name + ' · ' + ({ commands: 'Příkazy', profiles: 'Profily' }[S.view] || 'Přehled')
  $('#upd').textContent = S.updated ? 'aktualizováno ' + S.updated.toLocaleTimeString('cs-CZ') : ''
  // A refresh must not wipe what the user picked or typed in the command rows.
  if (!full && S.view === 'commands') return syncTargets()
  // Typed profile values live in the form until saved; a status refresh must not rebuild it.
  if (!full && S.view === 'profiles') return syncProfileControls()
  if (S.view === 'missing') return
  put($('#view'), S.view === 'commands' ? commands() : S.view === 'profiles' ? profilesView() : overview())
  if (S.view === 'commands') applyFilter()
  if (S.view === 'profiles') afterRender()
}
function overview() {
  if (S.docker === false) return '<div class="alert"><b>Docker neodpovídá.</b><span>Pokud Docker Desktop neběží, spusť ho — panel ho sám nespouští. Stav se obnoví sám.</span></div>'
  if (S.docker === null) return S.err ? `<div class="alert"><b>Stav nejde zjistit.</b><span>${esc(S.err)}</span></div>` : '<p class="meta">Zjišťuji stav…</p>'
  let h = ''
  const tr = S.traefik
  if (tr === 'noport' || tr === 'noport443' || tr === 'nonet') h += `<div class="alert"><b>Weby nepojedou.</b><span>Traefik běží, ale ${tr === 'noport' ? 'neposlouchá na portu 80' : tr === 'noport443' ? 'neposlouchá na portu 443' : 'není v síti dev_shared'}. Oprava znovu vytvoří jen Traefik.</span><button class="btn red" type="button" data-fix ${S.busy[ALL] ? 'disabled' : ''}>Opravit Traefik</button></div>`
  if (tr === 'down' && S.versions.some(v => S.cont[v.tag] === 'running')) h += `<div class="alert"><b>Traefik neběží.</b><span>Weby nebudou dostupné.</span><button class="btn red" type="button" data-shared ${S.busy[ALL] ? 'disabled' : ''}>Spustit sdílené služby</button></div>`
  const prim = stack.primary(S.env)
  h += '<div class="grid">' + S.versions.map(v => {
    const st = S.cont[v.tag], on = st === 'running', vs = S.vstate[v.tag] || {}, b = S.busy[v.tag]
    const can = vs.installed && !b ? '' : 'disabled'
    return `<div class="card ${on ? '' : 'off'}">
  <div class="ct"><h3>${esc(v.tag)}</h3>${v.tag === prim ? '<span class="star">primární</span>' : ''}<span class="st ${on ? 'on' : ''}"><i class="dot ${on ? 'on' : ''}"></i>${b ? 'pracuji…' : on ? 'běží' : st ? 'zastaveno' : 'nevytvořeno'}</span></div>
  <div class="meta">${esc(v.name)} · PHP ${esc(v.php)}</div>
  ${on ? `<div class="links"><a href="${stack.url(v.tag)}">Obchod ↗</a><a href="${esc(stack.admin(v.tag, S.env))}">Administrace ↗</a></div>` : '<div class="meta">Odkazy po spuštění</div>'}
  <div class="row">API Packety<span class="seg"><button type="button" data-api="${v.tag}:prod" aria-pressed="${vs.api === 'prod'}" ${can}>Produkce</button><button type="button" class="stage" data-api="${v.tag}:stage" aria-pressed="${vs.api === 'stage'}" ${can}>Stage</button></span></div>
  <div class="row">Dev režim PS${vs.dev === null && vs.installed ? ' <span class="meta">(neřízený)</span>' : ''}<button type="button" class="sw" role="switch" aria-label="Dev režim ${v.tag}" aria-checked="${vs.dev === true}" data-dev="${v.tag}" ${can}></button></div>
  <div class="acts">${on ? `<button class="btn" type="button" data-stop="${v.tag}" ${b ? 'disabled' : ''}>Zastavit</button><button class="btn ghost" type="button" data-term="shell:${v.tag}">Shell</button><button class="btn ghost" type="button" data-term="logs:${v.tag}">Logy</button>` : `<button class="btn pri" type="button" data-start="${v.tag}" ${b ? 'disabled' : ''}>Spustit</button>`}</div>
 </div>`
  }).join('') + '</div>'
  const n = S.inst.length, L = stack.instLimit
  h += `<div class="sect"><h3>Instance agentů</h3><span class="slots">${Array.from({ length: L }, (_, i) => `<i class="${i < n ? 'u' : ''}"></i>`).join('')}${n} z ${L} míst</span></div>`
  h += n ? S.inst.map(t => {
    const on = S.cont[t] === 'running'
    return `<div class="inst"><i class="dot ${on ? 'on' : ''}"></i><b>${esc(t)}</b><span class="grow meta">${on ? 'běží' : 'zastaveno'}</span>${on ? `<span class="links"><a href="${stack.url(esc(t))}">Obchod ↗</a></span>` : ''}<button class="btn" type="button" data-idown="${esc(t)}" ${S.busy[t] ? 'disabled' : ''}>Shodit</button></div>`
  }).join('') : '<div class="inst meta">Žádný agent teď nemá vlastní instanci.</div>'
  return h
}
// Keeps the version pickers current without touching what the user picked or typed.
function syncTargets() {
  for (const sel of document.querySelectorAll('select[id^="cv"]')) {
    const c = stack.commands[+sel.id.slice(2)]
    const tags = [...S.versions.map(v => v.tag), ...(c.inst ? S.inst : [])]
    const have = [...sel.options].map(o => o.value)
    if (have.join() === tags.join()) continue
    // A target that vanished stays selected as unavailable; runCmd refuses it instead of retargeting.
    const gone = sel.value && !tags.includes(sel.value) ? `<option value="${esc(sel.value)}" selected disabled>${esc(sel.value)} (už není)</option>` : ''
    const pick = sel.value || stack.primary(S.env)
    sel.innerHTML = gone + tags.map(t => `<option ${t === pick ? 'selected' : ''}>${esc(t)}</option>`).join('')
  }
}
// All rows are rendered once and the filter only hides them, so picked versions and typed ARGS survive filtering.
function commands() {
  const C = stack.commands
  const groups = [...new Set(C.map(c => c.g))]
  const prim = stack.primary(S.env)
  const vopts = c => S.versions.map(v => `<option ${v.tag === prim ? 'selected' : ''}>${esc(v.tag)}</option>`).join('') + (c.inst ? S.inst.map(t => `<option>${esc(t)}</option>`).join('') : '')
  return '<input class="search" id="cf" type="search" placeholder="Filtrovat příkazy (např. test, api, dopravci)" autocomplete="off">' +
    groups.map(g => `<div class="cg"><h4>${esc(g)}</h4>` + C.filter(c => c.g === g).map(c => {
      const id = C.indexOf(c)
      return `<div class="cmd" data-hay="${esc((c.t + ' ' + c.m + ' ' + c.d).toLowerCase())}">
  <div><b>${esc(c.t)}</b> ${c.danger ? '<span class="pill d">nevratné</span>' : ''}${c.term ? '<span class="pill t">v Terminálu</span>' : ''}<p>${esc(c.d)} <code>make ${esc(c.m)}</code></p></div>
  <div class="r">${c.v ? `<select id="cv${id}" aria-label="Verze">${vopts(c)}</select>` : ''}${c.country ? `<select id="cc${id}" aria-label="Země"><option value="">všechny země</option><option>cz</option><option>sk</option><option>hu</option><option>ro</option><option>pl</option></select><label class="meta"><input type="checkbox" id="cr${id}"> čerstvý feed</label>` : ''}${c.args !== undefined ? `<input id="ca${id}" placeholder="${esc(c.args)}" aria-label="ARGS" style="width:170px">` : ''}<button class="btn ${c.danger ? 'red' : 'pri'}" type="button" data-run="${id}">Spustit</button></div>
 </div>`
    }).join('') + '</div>').join('') + '<p class="meta" id="cnone" hidden>Nic neodpovídá.</p>'
}
function applyFilter() {
  const cf = $('#cf')
  if (!cf) return
  if (cf.value !== S.filter) cf.value = S.filter
  const f = S.filter.toLowerCase()
  let any = false
  for (const g of document.querySelectorAll('.cg')) {
    let shown = false
    for (const row of g.querySelectorAll('.cmd')) { row.hidden = !!f && !row.dataset.hay.includes(f); shown ||= !row.hidden }
    g.hidden = !shown
    any ||= shown
  }
  $('#cnone').hidden = any
}

/* actions */
function confirmBox(title, html, word, ok) {
  const ov = document.createElement('div')
  ov.className = 'ov'
  ov.innerHTML = `<div class="mod" role="dialog" aria-modal="true"><h3>${esc(title)}</h3><p>${html}</p>${word ? `<p>Pro potvrzení napiš <code>${esc(word)}</code></p><input id="mw" autocomplete="off">` : ''}<div class="acts"><button class="btn" type="button" data-c>Zrušit</button><button class="btn red" type="button" data-o ${word ? 'disabled' : ''}>Provést</button></div></div>`
  document.body.appendChild(ov)
  const o = ov.querySelector('[data-o]'), w = ov.querySelector('#mw')
  if (w) { w.focus(); w.oninput = () => { o.disabled = w.value !== word } } else o.focus()
  const close = () => ov.remove()
  ov.onclick = e => { if (e.target === ov || e.target.closest('[data-c]')) close(); else if (e.target === o && !o.disabled) { close(); ok() } }
  ov.onkeydown = e => { if (e.key === 'Escape') close() }
}
function runCmd(id) {
  const c = stack.commands[id]
  const tag = c.v ? ($('#cv' + id)?.value || '') : ''
  if (c.v && !S.versions.some(v => v.tag === tag) && !(c.inst && S.inst.includes(tag))) {
    line(`✗ ${c.t}: není vybraná známá verze — příkaz jsem nespustil.`, 'e')
    return
  }
  let extra = ''
  if (c.country) {
    const co = $('#cc' + id)?.value
    if (co) extra += ' COUNTRY=' + co
    if ($('#cr' + id)?.checked) extra += ' REFRESH=1'
  }
  const a = c.args !== undefined ? ($('#ca' + id)?.value || '').trim() : ''
  if (a) extra += ' ARGS=' + q(a)
  const cmd = mk(c.m, tag, extra)
  // make down-all looks for instances in its own checkout; from a worktree it would not see the agents' and stop their DB.
  // bin/drop ignores failing docker commands and still deletes src/: without a reachable Docker it would delete only half.
  if (c.m === 'drop' && S.docker !== true) {
    line(`✗ ${c.t}: Docker teď neodpovídá — mazání by smazalo jen soubory a databázi s image nechalo. Příkaz jsem nespustil.`, 'e')
    return
  }
  if (c.m === 'down-all' && S.instRoot !== S.root) {
    line(S.instRoot ? `✗ ${c.t}: složka stacku je worktree a instance agentů jsou v ${S.instRoot} — spusť to tam (Nastavení).`
      : `✗ ${c.t}: nepodařilo se ověřit, kde jsou instance agentů (git neodpověděl) — příkaz jsem nespustil.`, 'e')
    return
  }
  const go = () => c.term ? inTerminal(cmd, c.v ? tag : null) : run(cmd, c.all ? ALL : c.v ? tag : null)
  if (c.danger) confirmBox(c.t + (tag ? ' ' + tag : ''), esc(c.danger) + '. Příkaz: <code>' + esc(cmd) + '</code>', c.m === 'drop' ? tag : '', go)
  else go()
}
function settings() {
  if (document.querySelector('.ov')) return
  const ov = document.createElement('div')
  ov.className = 'ov'
  ov.innerHTML = `<div class="mod" role="dialog" aria-modal="true"><h3>Nastavení</h3><p>Složka dev-stacku ${esc(stack.name)} (kořen s Makefile).</p><input id="sroot" value="${esc(store.get(rootKey) || stack.defaultRoot)}" autocomplete="off"><p class="meta" id="serr"></p><div class="acts"><button class="btn" type="button" data-c>Zrušit</button><button class="btn pri" type="button" data-o>Uložit</button></div></div>`
  document.body.appendChild(ov)
  const close = () => ov.remove()
  ov.onclick = async e => {
    if (e.target === ov || e.target.closest('[data-c]')) return close()
    if (!e.target.closest('[data-o]')) return
    const v = $('#sroot').value.trim().replace(/\/$/, '')
    if (profilesDirty()) { $('#serr').textContent = 'Máš neuložené změny profilů — ulož je, nebo je zahoď přes „Zahodit změny".'; return }
    if (!(await api.exists(v + '/Makefile').catch(() => false))) { $('#serr').textContent = 'V té složce není Makefile.'; return }
    store.set(rootKey, v)
    close()
    boot()
  }
  ov.onkeydown = e => { if (e.key === 'Escape') close() }
}
function palette() {
  if (!S.ok || document.querySelector('.ov')) return
  const items = []
  S.versions.forEach(v => {
    const on = S.cont[v.tag] === 'running'
    items.push(on ? { t: 'Zastavit ' + v.tag, c: mk('down', v.tag), f: () => run(mk('down', v.tag), v.tag) } : { t: 'Spustit ' + v.tag, c: mk('up', v.tag), f: () => run(mk('up', v.tag), v.tag) })
    if (on) items.push({ t: 'Otevřít administraci ' + v.tag, c: v.tag + '.localhost', f: () => api.openUrl(stack.admin(v.tag, S.env)) })
  })
  stack.commands.forEach(c => { if (c.m !== 'up' && c.m !== 'down') items.push({ t: c.t, c: 'make ' + c.m, f: () => { S.view = 'commands'; S.filter = c.m; render() } }) })
  const ov = document.createElement('div')
  ov.className = 'ov'
  ov.innerHTML = '<div class="pal" role="dialog" aria-modal="true"><input id="pq" placeholder="Co chceš udělat?" autocomplete="off"><ul id="pl" role="listbox"></ul><footer>↑↓ vybrat · Enter spustit · Esc zavřít</footer></div>'
  document.body.appendChild(ov)
  let sel = 0, cur = items
  const qi = ov.querySelector('#pq'), ul = ov.querySelector('#pl')
  const draw = () => {
    const s = qi.value.toLowerCase()
    cur = items.filter(i => (i.t + ' ' + i.c).toLowerCase().includes(s))
    sel = Math.min(sel, Math.max(cur.length - 1, 0))
    ul.innerHTML = cur.map((i, n) => `<li role="option" data-i="${n}" aria-selected="${n === sel}">${esc(i.t)}<code>${esc(i.c)}</code></li>`).join('') || '<li>Nic nenalezeno</li>'
    ul.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' })
  }
  const close = () => ov.remove()
  const pick = n => { const it = cur[n]; if (!it) return; close(); it.f() }
  qi.oninput = () => { sel = 0; draw() }
  ov.onkeydown = e => {
    if (e.key === 'Escape') close()
    else if (e.key === 'ArrowDown') { sel = Math.min(sel + 1, cur.length - 1); draw(); e.preventDefault() }
    else if (e.key === 'ArrowUp') { sel = Math.max(sel - 1, 0); draw(); e.preventDefault() }
    else if (e.key === 'Enter') pick(sel)
  }
  ov.onclick = e => { const li = e.target.closest('li[data-i]'); if (li) pick(+li.dataset.i); else if (e.target === ov) close() }
  draw()
  qi.focus()
}

document.addEventListener('click', e => {
  // The app window must not navigate away: links open in the default browser.
  const a = e.target.closest('a[href^="http"]')
  if (a) { e.preventDefault(); api.openUrl(a.href).catch(err => line('✗ ' + err, 'e')); return }
  const b = e.target.closest('button')
  if (!b) return
  const d = b.dataset
  if (d.v) {
    if (!S.ok) return
    if (d.v === 'profiles') prepareProfiles().then(() => { S.view = 'profiles'; render() }).catch(err => line('✗ profily: ' + err, 'e'))
    else { S.view = d.v; render() }
  }
  else if (Object.keys(d).some(k => /^p(t|sec|ovr|reset|del|ren|pick|row|carriers|reload|discard|save|dry|apply)$/.test(k))) {
    onProfilesClick(b).then(again => { if (again) render() }).catch(err => line('✗ profily: ' + err, 'e'))
  }
  else if (d.start) run(mk('up', d.start), d.start)
  else if (d.stop) run(mk('down', d.stop), d.stop)
  else if (d.api) { const [t, to] = d.api.split(':'); if ((S.vstate[t] || {}).api !== to) run(mk('api-' + to, t), t) }
  else if (d.dev) run(mk((S.vstate[d.dev] || {}).dev === true ? 'dev-off' : 'dev-on', d.dev), d.dev)
  else if (d.term) { const [m, t] = d.term.split(':'); inTerminal(mk(m, t), t) }
  else if (d.fix !== undefined) run(stack.traefikFix, ALL)
  else if (d.shared !== undefined) run('make shared', ALL)
  else if (d.idown) confirmBox('Shodit ' + d.idown + '?', 'Instance patří agentovi — pokud na ní ještě pracuje, přijde o ni. Smaže kontejner, schéma i soubory instance.', '', () => run('make instance-down NAME=' + d.idown, d.idown))
  else if (d.run) runCmd(+d.run)
  else if (d.kill) { line('■ zastavuji: ' + S.procs[d.kill], 'w'); api.kill(+d.kill).catch(err => line('✗ ' + err, 'e')) }
  else if (b.id === 'kopen') palette()
  else if (b.id === 'reload') loadStatic().then(refresh).catch(err => line('✗ ' + err, 'e'))
  else if (b.id === 'settings' || b.id === 'settings2') settings()
  else if (b.id === 'cclr') $('#cout').textContent = ''
  else if (b.id === 'cmin') { const c = $('#con'); const m = c.dataset.min !== 'true'; c.dataset.min = m; b.textContent = m ? 'Zobrazit' : 'Skrýt' }
})
document.addEventListener('input', e => {
  if (e.target.id === 'cf') { S.filter = e.target.value; applyFilter() }
  else if (S.view === 'profiles') onProfilesInput(e.target)
})
document.addEventListener('keydown', e => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); palette() }
  else if (e.key === 'Enter' && e.target.dataset?.padd && onProfilesEnter(e.target)) {
    const key = e.target.dataset.padd
    render()
    document.querySelector(`[data-padd="${key}"]`)?.focus()
  }
})

/* start */
// Each boot gets a number; a boot overtaken by a newer one (settings saved meanwhile) stops before it installs a timer.
let timer = null, bootGen = 0
async function boot() {
  const gen = ++bootGen
  clearInterval(timer)
  Object.assign(S, { ok: false, env: {}, versions: [], vstate: {}, docker: null, err: '', cont: {}, traefik: null, inst: [], instRoot: '', updated: null })
  S.root = await api.resolve(store.get(rootKey) || stack.defaultRoot).catch(() => '')
  // Rebuild only the first time: the console and stop buttons of running commands must survive a settings change.
  if (!$('#view')) shell()
  // Locks, output and stop buttons of commands still running from before a reload come back first, whatever the folder.
  await adopt()
  if (!S.root || !(await api.exists(S.root + '/Makefile').catch(() => false))) {
    S.view = 'missing'
    render()
    put($('#view'), `<div class="alert"><b>Složka dev-stacku nenalezena.</b><span>Nastav cestu ke kořeni ${esc(stack.name)} dev-stacku.</span><button class="btn pri" type="button" id="settings2">Nastavení</button></div>`)
    return
  }
  S.ok = true
  S.view = 'overview'
  render()
  line(`# ${stack.name} · ${S.root}${inApp ? '' : ' (ukázková data — příkazy běží jen v aplikaci)'}`, 'c')
  try { await loadStatic() } catch (err) { line('✗ nejde načíst verze: ' + err, 'e') }
  await refresh()
  if (gen !== bootGen) return
  timer = setInterval(() => {
    if (document.visibilityState === 'visible' || Date.now() - (S.updated || 0) > 30000) refresh().catch(err => line('✗ ' + err, 'e'))
  }, 5000)
}

initProfiles({ S, api, stack, esc, line, run, confirmBox, render })
if (inApp) listen('open-settings', settings)
boot()
