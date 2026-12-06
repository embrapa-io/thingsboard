// Passo extra do teste de ponta a ponta: o app de exemplo (vuejs-pwa) COMANDA a válvula do Pantanal
// pela chave de aplicação, na tela Água, e o comando aparece no Histórico de comandos do Embrapa I/O.
//
// O script:
//   - guarda a equipe do projeto; o analista de TI dá ao pesquisador do Pantanal o papel Maintainer só
//     enquanto ele cria a aplicação "App PWA · válvula do Pantanal" (access command, válvula + medidor de nível);
//     a equipe é restaurada logo depois (o comando não depende do papel no projeto);
//   - sobe o build existente do app (vite preview em ../../pwa/dist), informa a chave nas configurações,
//     abre a tela Água, abre/fecha a válvula pelo botão do cartão e devolve ao estado inicial;
//   - confere o histórico de comandos da aplicação (2 setValve, ok) e imprime o Histórico na aba Aplicações;
//   - no fim DEIXA a aplicação ativa e grava a chave num arquivo fora do repositório (a chave não é impressa).
// Prints: relatorio-ponta-a-ponta/img/45-app-pwa-valvula.png e 45-historico-pwa.png (não sobrescreve existentes).
// Antes: `npm run build` em ../../pwa (com TEMP local). Uso:
//   node 45-app-pwa-comando.mjs
import { spawn } from 'node:child_process'
import { writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { login } from './_login.mjs'
import { abrir, sleep, IMG } from './_navegador.mjs'

const AQUI = dirname(fileURLToPath(import.meta.url))
const PWA = join(AQUI, '..', '..', 'pwa')
const APP = 'http://localhost:4173'
const API = 'http://localhost:8090'
const APPS = 'http://localhost:9090/applications'
const UNIX = 'pecuaria-corte'
const ANALISTA = 'analista.ti@embrapa.br'
const PANTANAL = 'pesquisador.pantanal@embrapa.br'
const NOME_APP = 'App PWA · válvula do Pantanal'
const ARQUIVO_CHAVE = 'C:/Users/d.gowert/AppData/Local/Temp/claude/s/015320756270/scratchpad/chave-app-pwa-valvula.txt'
const HOME = `typeof vm.projectIot === 'function' && typeof vm.projectTeam === 'function'`
const IOT = `typeof vm.handleAssetChange === 'function' && typeof vm.linkSelected === 'function'`
const APLICACOES = `typeof vm.openHistory === 'function'`

const resultados = []
const verifica = (id, texto, ok, detalhe) => {
  resultados.push({ id, texto, ok, detalhe })
  console.log(`${ok ? 'PASS' : 'FALHA'} ${id} — ${texto}${detalhe ? ' | ' + detalhe : ''}`)
}

const tokens = {}
const api = async (email, method, path, body) => {
  tokens[email] ||= (await login(email)).token
  const r = await fetch(API + path, { method, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tokens[email] }, body: body === undefined ? undefined : JSON.stringify(body) })
  const t = await r.text(); let j = null; try { j = JSON.parse(t) } catch {}
  return { status: r.status, json: j }
}
const comando = async (key, device, body) => {
  const r = await fetch(APPS + '/rpc/twoway/' + device, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-API-Key': key }, body: JSON.stringify(body) })
  const t = await r.text(); let j = null; try { j = JSON.parse(t) } catch {}
  return { status: r.status, json: j }
}
const equipe = async () => {
  const p = ((await api(ANALISTA, 'GET', '/projects')).json || []).find(x => x.unix === UNIX)
  return p ? p.team.map(m => ({ email: m.email, role: m.role })) : []
}
// não sobrescreve print existente: se o arquivo já existe, acrescenta a data ao nome
const nomeLivre = nome => existsSync(join(IMG, nome + '.png')) ? `${nome}-${new Date().toISOString().slice(0, 10)}` : nome

// print do histórico com a sessão do analista (como o printHistorico do 33)
async function printHistorico (appId) {
  const nav = await abrir(ANALISTA, { largura: 1366, altura: 900 })
  try {
    await nav.inicio()
    await nav.vm(HOME, `const p = (vm.projects || []).find(p => p.unix === ${JSON.stringify(UNIX)}); if (!p) return false; vm.projectIot(p); return true`)
    await nav.esperar(`!!document.querySelector('.iot-panel')`)
    await nav.esperar(`(window.__vm(vm => ${IOT}) || {}).loadingAssets === false`, 20000)
    await nav.vm(IOT, `vm.tab = 3; return true`)
    await nav.esperar(`!!window.__vm(vm => ${APLICACOES}) && (window.__vm(vm => ${APLICACOES}).apps || []).some(a => a.id === ${JSON.stringify(appId)})`, 20000)
    await nav.vm(APLICACOES, `const a = vm.apps.find(a => a.id === ${JSON.stringify(appId)}); await vm.openHistory(a); return true`)
    const carregou = await nav.esperar(`(() => { const vm = window.__vm(vm => ${APLICACOES}); return vm && !vm.history.loading && vm.history.items.length > 0 })()`, 20000)
    await sleep(800)
    await nav.print(nomeLivre('45-historico-pwa'))
    return carregou
  } finally {
    nav.fechar()
  }
}

if (!existsSync(join(PWA, 'dist', 'sw.js'))) { console.error('Rode `npm run build` em ' + PWA); process.exit(1) }

const timeOriginal = await equipe()
if (!timeOriginal.some(m => m.email === PANTANAL)) throw new Error('o pesquisador do Pantanal não está no projeto ' + UNIX)
let equipeRestaurada = false
const restaurarEquipe = async () => {
  const r = await api(ANALISTA, 'POST', '/team', { unix: UNIX, team: timeOriginal })
  equipeRestaurada = r.status === 200
  return r
}

let chave = null
let appId = null
let valvulaId = null
let estadoInicial = null
let preview = null
let nav = null

try {
  // --- 1/2. equipe e aplicação
  const vinculados = (await api(ANALISTA, 'GET', '/iot/devices/linked/' + UNIX)).json || []
  const id = d => d.id || d.deviceId
  const valvula = vinculados.find(d => d.name === 'Valvula_Agua_Remota_Pantanal_01')
  const nivel = vinculados.find(d => d.name === 'Medidor_Nivel_Reservatorio_Pantanal_02')
  if (!valvula || !nivel) throw new Error('válvula ou medidor de nível do Pantanal não estão vinculados ao projeto')
  valvulaId = id(valvula)

  // evita lixo: revoga aplicação ativa de execução anterior com o mesmo nome
  for (const a of ((await api(ANALISTA, 'GET', '/iot/apps/' + UNIX)).json || {}).apps || []) {
    if (a.name === NOME_APP && a.status === 'active') await api(ANALISTA, 'DELETE', `/iot/apps/${UNIX}/${a.id}`)
  }

  const promovido = await api(ANALISTA, 'POST', '/team', { unix: UNIX, team: timeOriginal.map(m => m.email === PANTANAL ? { ...m, role: 'Maintainer' } : m) })
  verifica('P0', 'o analista dá ao Pantanal o papel Maintainer, temporariamente', promovido.status === 200, String(promovido.status))

  const c = await api(PANTANAL, 'POST', '/iot/apps/' + UNIX, { name: NOME_APP, description: 'Teste 45: o app PWA comanda a válvula', access: 'command', devices: [valvulaId, id(nivel)] })
  if (c.status === 201) { chave = c.json.key; appId = c.json.app.id }
  verifica('A1', 'o Pantanal cria a aplicação com access command e a válvula comandável', c.status === 201 && c.json.app.access === 'command' && c.json.app.commandDevices.includes(valvulaId),
    `${c.status}; commandDevices=${JSON.stringify(c.json && c.json.app && c.json.app.commandDevices)}`)
  if (!chave) throw new Error('a aplicação não foi criada')

  // --- 3. equipe de volta ao normal
  const r = await restaurarEquipe()
  verifica('R1', 'equipe original restaurada logo após criar a aplicação', r.status === 200, String(r.status))

  // estado inicial pela própria chave (entra no histórico como getState; o histórico é conferido só por setValve)
  const est = await comando(chave, valvulaId, { method: 'getState' })
  estadoInicial = est.json && est.json.state && est.json.state.valveOpen
  if (typeof estadoInicial !== 'boolean') throw new Error('getState sem estado da válvula: ' + JSON.stringify(est.json))

  // --- 4. o PWA
  preview = spawn(process.execPath, [join(PWA, 'node_modules', 'vite', 'bin', 'vite.js'), 'preview'], { cwd: PWA, stdio: 'ignore' })
  for (let i = 0; i < 40; i++) { try { await fetch(APP); break } catch { await sleep(500) } }

  nav = await abrir(null, { largura: 1366, altura: 900 })
  const printTela = nav.print
  nav.print = async nome => { await nav.js(`document.querySelectorAll('.v-snackbar').forEach(e => e.remove()); true`); return printTela(nome) }
  await nav.send('Page.navigate', { url: APP + '/settings' })
  await nav.esperar(`!!document.querySelector('input[type=password]')`)
  await nav.js(`(() => { const i = document.querySelector('input[type=password]'); i.value = ${JSON.stringify(chave)}; i.dispatchEvent(new Event('input')); return true })()`)
  await sleep(300)
  await nav.js(`[...document.querySelectorAll('button')].find(b => b.innerText.toLowerCase().includes('testar e salvar')).click(); true`)
  verifica('W1', 'o app aceita a chave nas configurações', await nav.esperar(`document.body.innerText.includes('Chave aceita')`))

  await nav.send('Page.navigate', { url: APP + '/agua' })
  const cartao = `[data-testid="valvula-${valvulaId}"]`
  const achou = await nav.esperar(`!!document.querySelector('${cartao}')`, 60000)
  verifica('W2', 'a tela Água mostra o cartão da válvula do Pantanal (data-testid valvula-<id>)', achou)
  if (!achou) throw new Error('cartão da válvula não apareceu')

  const lerEstado = () => nav.js(`(document.querySelector('${cartao} [data-testid="valvula-estado"]') || {}).innerText || ''`)
  const aberta = async () => /abert/i.test(await lerEstado())
  const esperarEstado = async abertaEsperada => {
    for (let i = 0; i < 40; i++) { if (await aberta() === abertaEsperada && /abert|fechad/i.test(await lerEstado())) return true; await sleep(500) }
    return false
  }
  const clicar = async botao => {
    // o resultado do clique anterior continua na tela: espera o texto mudar
    const antes = await nav.js(`(document.querySelector('${cartao} [data-testid="valvula-resultado"]') || {}).innerText || ''`)
    await nav.js(`document.querySelector('${cartao} [data-testid="${botao}"]').click(); true`)
    const apareceu = await nav.esperar(`(() => { const e = document.querySelector('${cartao} [data-testid="valvula-resultado"]'); return !!e && e.innerText !== ${JSON.stringify(antes)} })()`, 20000)
    await sleep(500)
    const texto = apareceu ? await nav.js(`document.querySelector('${cartao} [data-testid="valvula-resultado"]').innerText`) : ''
    return { apareceu, texto, semErro: apareceu && !/erro|falha|recusad|negad|indispon/i.test(texto) }
  }

  const inicialPwa = await aberta()
  verifica('W3', 'o estado lido no cartão confere com o getState pela chave', inicialPwa === estadoInicial, `PWA ${inicialPwa ? 'aberta' : 'fechada'}; chave ${estadoInicial ? 'aberta' : 'fechada'}`)

  const primeiro = await clicar(inicialPwa ? 'valvula-fechar' : 'valvula-abrir')
  const mudou = await esperarEstado(!inicialPwa)
  verifica('C1', `o botão ${inicialPwa ? 'Fechar' : 'Abrir'} comanda a válvula: resultado sem erro e estado muda`, primeiro.semErro && mudou, primeiro.texto)
  await sleep(1000)
  await nav.print(nomeLivre('45-app-pwa-valvula'))

  const segundo = await clicar(inicialPwa ? 'valvula-abrir' : 'valvula-fechar')
  const voltou = await esperarEstado(inicialPwa)
  verifica('C2', 'o botão oposto devolve a válvula ao estado inicial', segundo.semErro && voltou, segundo.texto)
  if (nav.erros.length) console.log('erros no navegador:', nav.erros.slice(0, 5))

  // --- 5. histórico no Embrapa I/O
  const h = await api(ANALISTA, 'GET', `/iot/apps/${UNIX}/${appId}/commands`)
  const sets = ((h.json && h.json.commands) || []).filter(i => i.method === 'setValve')
  verifica('H1', 'o histórico (sessão do analista) tem os 2 setValve do PWA, ambos ok', h.status === 200 && sets.length === 2 && sets.every(i => i.ok), `${h.status}; ${sets.length} setValve`)
  verifica('H2', 'os setValve vêm do mais recente ao mais antigo', sets.length === 2 && new Date(sets[0].created) >= new Date(sets[1].created),
    JSON.stringify(sets.map(i => i.created)))

  // --- 6. print do histórico na aba Aplicações
  verifica('H3', 'o Histórico de comandos aparece na aba Aplicações (print 45-historico-pwa)', await printHistorico(appId))
} finally {
  if (nav) nav.fechar()
  if (preview) preview.kill()
  // garante a válvula no estado inicial
  if (chave && valvulaId && typeof estadoInicial === 'boolean') {
    const atual = await comando(chave, valvulaId, { method: 'getState' })
    if (atual.json && atual.json.state && atual.json.state.valveOpen !== estadoInicial) {
      await comando(chave, valvulaId, { method: 'setValve', params: { open: estadoInicial } })
    }
    const fim = await comando(chave, valvulaId, { method: 'getState' })
    verifica('Z1', 'a válvula terminou no estado inicial', !!fim.json && !!fim.json.state && fim.json.state.valveOpen === estadoInicial)
  }
  // garante a equipe original
  if (!equipeRestaurada) await restaurarEquipe()
  verifica('Z2', 'equipe original restaurada', JSON.stringify(await equipe()) === JSON.stringify(timeOriginal))
  // a aplicação fica ATIVA; a chave vai para fora do repositório
  if (chave) {
    mkdirSync(dirname(ARQUIVO_CHAVE), { recursive: true })
    writeFileSync(ARQUIVO_CHAVE, chave)
    console.log('chave gravada em ' + ARQUIVO_CHAVE + ' (aplicação ativa)')
  }
}

const pasta = join(AQUI, 'resultados')
mkdirSync(pasta, { recursive: true })
writeFileSync(join(pasta, `45-app-pwa-comando-${new Date().toISOString().replace(/[:.]/g, '-')}.json`), JSON.stringify(resultados, null, 2))
console.log(`\n${resultados.filter(r => r.ok).length}/${resultados.length} PASS`)
process.exit(resultados.every(r => r.ok) ? 0 : 1)
