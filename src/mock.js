// Sample stack for UI development in the browser. Nothing here touches a real stack.
const ROOT = '/Users/dev/ps-docker'
const compose = (ver, php) => `environment:\n  PS_VERSION: "${ver}"\n${php ? `build:\n  context: ./images/${php}\n` : ''}`
const defines = (dev, stage) => [
  dev === null ? '' : `// >>> packetery-dev DEV MODE (managed by make dev-on/dev-off)\ndefine('_PS_MODE_DEV_', ${dev});\n// <<< packetery-dev DEV MODE`,
  stage ? `// >>> packetery-dev SOAP WSDL override\ndefine('_PACKETERY_SOAP_WSDL_URL_', 'https://stage.example/soap.wsdl');\n// <<< packetery-dev SOAP WSDL override` : '',
].join('\n')

const files = {
  [`${ROOT}/Makefile`]: '',
  [`${ROOT}/.env`]: 'DEFAULT_PS=ps91\nPS_FOLDER_ADMIN=admin1234\n',
  [`${ROOT}/compose.base-ps.yml`]: '',
  [`${ROOT}/compose.ps91.yml`]: compose('9.1.3-5.0', 'php85'),
  [`${ROOT}/compose.ps82.yml`]: compose('8.2.6'),
  [`${ROOT}/compose.ps178.yml`]: compose('1.7.8.11', 'php74'),
  [`${ROOT}/src/ps91/config/defines_custom.inc.php`]: defines(true, true),
  [`${ROOT}/src/ps82/config/defines_custom.inc.php`]: defines(true, false),
  [`${ROOT}/src/ps178/config/defines_custom.inc.php`]: defines(null, false),
  [`${ROOT}/tools/profiles/base.yml`]: `# Sdílený profil (ukázka)
cod_payments:
  - ps_cashondelivery

locations:
  zones:
    - "Česká republika"
    - "Slovensko"
  countries:
    - { iso: CZ, zone: "Česká republika" }
    - { iso: SK, zone: "Slovensko" }

# Aditivní dle packeta_id.
carriers:
  - { name: "Zásilkovna – výdejní místa", packeta_id: zpoint }
  - { name: "Zásilkovna – doručení domů", packeta_id: 106 }

products:
  - { name: "Test lehký", price: 290, weight: 0.5 }
  - { name: "Test bez váhy", price: 590 }

customer:
  email: "fe-test@example.com"
  password: "packeta123"
  firstname: "Milan"
  lastname: "Zásilka"
  addresses:
    - { alias: "Domů CZ", address1: "Václavské náměstí 1", city: "Praha", postcode: "110 00", country: CZ, phone: "+420555000111" }
`,
  [`${ROOT}/tools/profiles/ps82.yml`]: '# Odchylky pro ps82 — override nad base.yml.\n',
}
const running = new Set(['ps91', 'ps82', 'dev_traefik', 'adminer', 'mailpit', 'dev_db', 'ps91foo'])
const dirs = { [`${ROOT}/instances`]: ['ps91foo'] }
const norm = p => p.replace(/^~\/dev\/pes-projects-docker\/ps-docker/, ROOT)
let seq = 0

export const mock = {
  async readText(path) {
    const t = files[norm(path)]
    if (t === undefined) throw `ENOENT: ${path}`
    return t
  },
  async listDir(path) {
    const p = norm(path)
    if (dirs[p]) return dirs[p].map(name => ({ name, is_dir: true }))
    const names = Object.keys(files).filter(f => f.startsWith(p + '/') && !f.slice(p.length + 1).includes('/'))
    if (!names.length) throw `ENOENT: ${path}`
    return names.map(f => ({ name: f.slice(p.length + 1), is_dir: false }))
  },
  async exists(path) { return norm(path) + '' in files || !!dirs[norm(path)] },
  async resolve(path) { return norm(path) },
  async exec(script) {
    if (script.startsWith('git rev-parse')) return { out: `${ROOT}/.git\n`, code: 0 }
    if (script.startsWith('make carriers')) return { out: 'Zásilkovna dopravci pro CZ: 2\n  - [106] CZ Zásilkovna domů HD (CZ)\n  - [13] CZ Česká pošta (CZ)\n', code: 0 }
    const ps = ['ps91', 'ps82', 'ps178', 'dev_traefik', 'adminer', 'mailpit', 'dev_db', 'ps91foo']
      .map(n => `${n}\t${running.has(n) ? 'running' : 'exited'}`).join('\n')
    return { out: `${ps}\n__PORT__\n0.0.0.0:80\n__PORT443__\n0.0.0.0:443\n__NET__\ndev_shared \n`, code: 0 }
  },
  async spawn(script, cwd, key, onData, onExit) {
    const id = ++seq
    const m = script.match(/make (\S+)(?: PS=(\S+))?/)
    const lines = [`(ukázka) ${script}`, '…', 'hotovo']
    let i = 0
    const tick = () => {
      if (i < lines.length) { onData(lines[i++] + '\n'); setTimeout(tick, 300) }
      else {
        if (m?.[1] === 'up') running.add(m[2])
        if (m?.[1] === 'down') running.delete(m[2])
        onExit(0)
      }
    }
    setTimeout(tick, 200)
    return id
  },
  async writeText(path, content) { files[norm(path)] = content },
  async kill() {},
  attach() {},
  async listProcs() { return [] },
  async openUrl(url) { window.open(url, '_blank') },
  async terminal(cwd, command) { console.log('terminal:', cwd, command) },
}
