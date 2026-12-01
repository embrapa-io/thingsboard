// Passo 11 do teste de ponta a ponta: a Fazenda Nhumirim (Embrapa Pantanal), localidade com internet instável,
// com o ThingsBoard Edge. O medidor de nível e a válvula falam com o Edge pela rede local; o Edge sincroniza com
// a Central. Com a conexão com a Central cortada, as leituras continuam no Edge e chegam à Central quando ela volta.
//
// A licença Free permite um único Edge (Edge01). Ele era da Embrapa Gado de Corte, com o grupo do PAVAP, que nem o
// usava (o simulador ligava esses dispositivos direto à Central). Aqui ele passa à Embrapa Pantanal.
//
//   node 39-edge-pantanal.mjs --preparar   Edge01 → Embrapa Pantanal, com os grupos da Fazenda Nhumirim
//   node 39-edge-pantanal.mjs              o teste (corta a rede do Edge com a Central por QUEDA_MIN minutos)
//   node 39-edge-pantanal.mjs --desfazer   Edge01 de volta à Embrapa Gado de Corte, com os grupos do PAVAP
//
// O simulador (devicesIoT-simulator) precisa estar com "broker": "edge" nos dois dispositivos do Pantanal.
import { execFileSync } from 'node:child_process'
import { writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { T, list, page, must, sleep } from '../rbac/lib.mjs'

const AQUI = dirname(fileURLToPath(import.meta.url))
const EDGE_NOME = 'Edge01'
const PANTANAL = 'Embrapa Pantanal'
const GADO = 'Embrapa Gado de Corte'
const NHUMIRIM = 'Campo experimental Fazenda Nhumirim – Embrapa Pantanal'
const PAVAP = 'Laboratório de Parasitologia Veterinária Aplicada (PAVAP)'
const GRUPOS = lab => ({ DEVICE: [`${lab} · Dispositivos`], USER: [`${lab} · Responsáveis`, `${lab} · Equipe`], DASHBOARD: [`${lab} · Painéis`] })

const cliente = async titulo => list(await T('GET', '/api/customers' + page)).find(c => c.title === titulo)
const edge = async () => list(await T('GET', '/api/edges' + page)).find(e => e.name === EDGE_NOME)
const gruposDoDono = async (tipo, dono) =>
  list(await T('GET', `/api/entityGroups/CUSTOMER/${dono.id.id}/${tipo}`))
const gruposNoEdge = async (e, tipo) => list(await T('GET', `/api/allEntityGroups/edge/${e.id.id}/${tipo}` + page))

// tira do Edge os grupos de um dono, troca o dono do Edge e atribui os grupos da localidade
async function moverEdge (destino, localidade, origem) {
  const e = await edge()
  for (const tipo of ['DEVICE', 'USER', 'DASHBOARD', 'ASSET']) {
    for (const g of await gruposNoEdge(e, tipo)) {
      if (g.ownerId && g.ownerId.id === origem.id.id && !/^\[Edge\]/.test(g.name)) {
        const r = await T('DELETE', `/api/edge/${e.id.id}/entityGroup/${g.id.id}/${tipo}`)
        console.log('retira do Edge:', tipo, g.name, r.status)
      }
    }
  }
  const dono = await T('POST', `/api/owner/CUSTOMER/${destino.id.id}/EDGE/${e.id.id}`)
  console.log('dono do Edge →', destino.title, dono.status, dono.status === 200 ? '' : dono.text.slice(0, 200))
  const nomes = GRUPOS(localidade)
  for (const tipo of Object.keys(nomes)) {
    const doDestino = await gruposDoDono(tipo, destino)
    for (const nome of nomes[tipo]) {
      const g = doDestino.find(x => x.name === nome)
      if (!g) { console.log('grupo não encontrado:', tipo, nome); continue }
      const r = await T('POST', `/api/edge/${e.id.id}/entityGroup/${g.id.id}/${tipo}`)
      console.log('atribui ao Edge:', tipo, nome, r.status)
    }
  }
}

async function situacao () {
  const e = await edge()
  const dono = e.ownerId.entityType === 'CUSTOMER' ? (await T('GET', '/api/customer/' + e.ownerId.id)).json.title : e.ownerId.entityType
  const out = { dono }
  for (const tipo of ['DEVICE', 'USER', 'DASHBOARD']) out[tipo] = (await gruposNoEdge(e, tipo)).map(g => g.name)
  const ativo = (await T('GET', `/api/plugins/telemetry/EDGE/${e.id.id}/values/attributes/SERVER_SCOPE?keys=active,lastConnectTime,lastDisconnectTime`)).json || []
  out.atributos = Object.fromEntries(ativo.map(a => [a.key, a.value]))
  return out
}

if (process.argv.includes('--preparar')) {
  await moverEdge(await cliente(PANTANAL), NHUMIRIM, await cliente(GADO))
  console.log(JSON.stringify(await situacao(), null, 2))
  process.exit(0)
}
if (process.argv.includes('--desfazer')) {
  await moverEdge(await cliente(GADO), PAVAP, await cliente(PANTANAL))
  console.log(JSON.stringify(await situacao(), null, 2))
  process.exit(0)
}
if (process.argv.includes('--situacao')) {
  console.log(JSON.stringify(await situacao(), null, 2))
  process.exit(0)
}

// ---------------------------------------------------------------------------------------------------
// O teste
const QUEDA_MIN = Number(process.env.QUEDA_MIN || 5)
const EDGE_CONTAINER = 'thingsboard_edge-edge-1'
const REDE_CENTRAL = 'io_thingsboard'
const REDE_LOCAL = 'io_thingsboard_edge'
const PROXY = 'edge-lan-ui' // a "rede da fazenda": abre a tela do Edge pela rede local, mesmo sem a Central
const PORTA_LOCAL = 19190
const NIVEL = { id: 'd8aeeab0-805a-11f1-8437-03b581bdbdfe', nome: 'Medidor_Nivel_Reservatorio_Pantanal_02', chave: 'level' }
const VALVULA = { id: 'd91af2f0-805a-11f1-8437-03b581bdbdfe', nome: 'Valvula_Agua_Remota_Pantanal_01', chave: 'valveOpen' }
const LOCAL = { email: 'sede.nhumirim.edge@embrapa.local', senha: 'Nhumirim-' + Math.random().toString(36).slice(2, 10) + '!9' }

const resultados = []
const verifica = (id, texto, ok, detalhe = '') => { resultados.push({ id, texto, ok, detalhe }); console.log(`${ok ? 'PASS' : 'FALHA'} ${id} — ${texto}${detalhe ? ' | ' + detalhe : ''}`) }
const info = (id, texto, detalhe) => { resultados.push({ id, texto, info: true, detalhe }); console.log(`INFO ${id} — ${texto} | ${detalhe}`) }
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim()
const hora = ts => new Date(ts).toLocaleTimeString('pt-BR', { timeZone: 'America/Campo_Grande' })

// leituras no banco do próprio Edge (ts_kv), por dispositivo e chave, a partir de um instante
const noEdge = (dev, desde) => Number(docker('exec', 'thingsboard_edge-db-1', 'psql', '-U', 'edge', '-d', 'edge', '-At', '-c',
  `select count(*) from ts_kv t join key_dictionary k on k.key_id = t.key where t.entity_id = '${dev.id}' and k.key = '${dev.chave}' and t.ts > ${desde};`))
// leituras na Central, numa janela
const naCentral = async (dev, inicio, fim) => {
  const r = (await T('GET', `/api/plugins/telemetry/DEVICE/${dev.id}/values/timeseries?keys=${dev.chave}&startTs=${inicio}&endTs=${fim}&limit=10000`)).json || {}
  return (r[dev.chave] || []).map(p => p.ts).sort((a, b) => a - b)
}
const ultimoNaCentral = async dev => {
  const r = (await T('GET', `/api/plugins/telemetry/DEVICE/${dev.id}/values/timeseries?keys=${dev.chave}`)).json || {}
  return ((r[dev.chave] || [])[0] || {}).ts || 0
}
const edgeAtivo = async e => {
  const a = (await T('GET', `/api/plugins/telemetry/EDGE/${e.id.id}/values/attributes/SERVER_SCOPE?keys=active`)).json || []
  return (a.find(x => x.key === 'active') || {}).value
}
const esperar = async (cond, ms, passo = 5000) => { const fim = Date.now() + ms; while (Date.now() < fim) { if (await cond()) return true; await sleep(passo) } return false }

// usuário da Equipe da Fazenda Nhumirim, só durante o teste: quem está na sede da fazenda e abre a tela local do Edge
async function criarUsuarioLocal () {
  const pantanal = await cliente(PANTANAL)
  const equipe = (await gruposDoDono('USER', pantanal)).find(g => g.name === `${NHUMIRIM} · Equipe`)
  const antigo = list(await T('GET', `/api/customer/${pantanal.id.id}/users` + page)).find(u => u.email === LOCAL.email)
  if (antigo) await T('DELETE', '/api/user/' + antigo.id.id)
  const u = must(await T('POST', `/api/user?sendActivationMail=false&entityGroupId=${equipe.id.id}`,
    { email: LOCAL.email, authority: 'CUSTOMER_USER', customerId: pantanal.id, firstName: 'Sede', lastName: 'Nhumirim (teste do Edge)' }), 'usuário local')
  const link = (await T('GET', `/api/user/${u.id.id}/activationLink`)).text
  const activateToken = new URL(link.replace(/^"|"$/g, '')).searchParams.get('activateToken')
  must(await T('POST', '/api/noauth/activate?sendActivationMail=false', { activateToken, password: LOCAL.senha }), 'ativação')
  return u
}
const loginLocal = async porta => {
  try {
    const r = await fetch(`http://127.0.0.1:${porta}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: LOCAL.email, password: LOCAL.senha }), signal: AbortSignal.timeout(8000) })
    return r.status
  } catch { return 'sem resposta' }
}

// print do painel na tela local do Edge, entrando pelo formulário de login
async function printPainelLocal (painelId, nome) {
  const { abrir } = await import('./_navegador.mjs')
  const nav = await abrir(null, { largura: 1366, altura: 860 })
  try {
    await nav.send('Page.navigate', { url: `http://127.0.0.1:${PORTA_LOCAL}/login` })
    await nav.esperar(`!!document.querySelector('input[formcontrolname=username]')`, 40000)
    await nav.js(`(() => { const set = (sel, v) => { const i = document.querySelector(sel); i.value = v; i.dispatchEvent(new Event('input', { bubbles: true })) }; set('input[formcontrolname=username]', ${JSON.stringify(LOCAL.email)}); set('input[formcontrolname=password]', ${JSON.stringify(LOCAL.senha)}); document.querySelector('button[type=submit]').click(); return true })()`)
    await nav.esperar(`!location.pathname.startsWith('/login')`, 30000)
    await nav.send('Page.navigate', { url: `http://127.0.0.1:${PORTA_LOCAL}/dashboards/${painelId}` })
    const ok = await nav.esperar(`document.querySelectorAll('tb-widget, .tb-widget').length > 0`, 45000)
    await sleep(6000)
    await nav.print(nome)
    return ok
  } finally { nav.fechar() }
}

let usuario = null
let desconectado = false
try {
  // --- preparação
  const st = await situacao()
  verifica('E1', 'o Edge01 pertence à Embrapa Pantanal, com os grupos da Fazenda Nhumirim (sem o PAVAP)',
    st.dono === PANTANAL && st.DEVICE.length === 1 && st.DEVICE[0] === `${NHUMIRIM} · Dispositivos`, `${st.dono} · ${st.DEVICE.join(', ')}`)
  const e = await edge()
  verifica('E2', 'o Edge está conectado à Central', (await edgeAtivo(e)) === true)
  const noBancoDoEdge = docker('exec', 'thingsboard_edge-db-1', 'psql', '-U', 'edge', '-d', 'edge', '-At', '-c', 'select name from device order by name;').split('\n')
  verifica('E3', 'no banco do Edge estão só os 2 dispositivos da Fazenda Nhumirim', noBancoDoEdge.length === 2 && noBancoDoEdge.every(n => /Pantanal/.test(n)), noBancoDoEdge.join(', '))
  const atraso = Date.now() - await ultimoNaCentral(NIVEL)
  verifica('E4', 'antes da queda, a leitura do medidor sai do Edge e chega à Central', atraso < 150000, `última há ${Math.round(atraso / 1000)} s`)

  usuario = await criarUsuarioLocal()
  const chegou = await esperar(async () => (await loginLocal(9190)) === 200, 90000)
  verifica('E5', 'a conta da sede da fazenda (Equipe da Fazenda Nhumirim) é levada ao Edge e entra na tela local', chegou)
  const painel = list(await T('GET', '/api/tenant/dashboards' + page + '&textSearch=Nhumirim')).find(d => /Nhumirim/.test(d.title))

  try { docker('rm', '-f', PROXY) } catch {}
  docker('run', '-d', '--name', PROXY, '--network', REDE_LOCAL, '-p', `127.0.0.1:${PORTA_LOCAL}:${PORTA_LOCAL}`, 'alpine:3.21', 'sh', '-c',
    `apk add --no-cache socat >/dev/null 2>&1 && socat TCP-LISTEN:${PORTA_LOCAL},fork,reuseaddr TCP:edge:8080`)
  await esperar(async () => (await loginLocal(PORTA_LOCAL)) === 200, 60000, 3000)

  // --- a queda: o Edge perde a rede da Central; a rede local (dispositivos e sede da fazenda) continua
  const t0 = Date.now()
  docker('network', 'disconnect', REDE_CENTRAL, EDGE_CONTAINER)
  desconectado = true
  console.log(`\nqueda às ${hora(t0)}, por ${QUEDA_MIN} min`)
  const inativo = await esperar(async () => (await edgeAtivo(e)) === false, 120000)
  info('Q1', 'a Central percebe que o Edge caiu (atributo active)', inativo ? `inativo em ${Math.round((Date.now() - t0) / 1000)} s` : 'não marcou em 2 min')

  // comando mandado pela Central durante a queda
  const tc = Date.now()
  const rpc = await T('POST', `/api/plugins/rpc/twoway/${VALVULA.id}`, { method: 'getState', params: {}, timeout: 5000 })
  verifica('Q2', 'comando mandado pela Central durante a queda não chega à válvula', rpc.status !== 200, `HTTP ${rpc.status} em ${Math.round((Date.now() - tc) / 1000)} s`)

  // painel local, pela rede da fazenda
  info('Q3', 'a porta publicada do Edge no notebook (9190) durante a queda', String(await loginLocal(9190)))
  const local = await loginLocal(PORTA_LOCAL)
  verifica('Q4', 'pela rede local, a sede da fazenda entra na tela do Edge durante a queda', local === 200, String(local))
  const restante = t0 + QUEDA_MIN * 60000 - Date.now() - 60000
  if (restante > 0) await sleep(restante)
  const painelOk = painel ? await printPainelLocal(painel.id.id, '103-edge-painel-local-sem-central') : false
  verifica('Q5', 'o painel da Fazenda Nhumirim abre na tela local do Edge, sem a Central (print 103)', painelOk, painel ? painel.title : 'painel não encontrado')
  const fimQueda = t0 + QUEDA_MIN * 60000
  if (fimQueda > Date.now()) await sleep(fimQueda - Date.now())

  const t1 = Date.now()
  const guardadas = { nivel: noEdge(NIVEL, t0), valvula: noEdge(VALVULA, t0) }
  const ultimaCentral = await ultimoNaCentral(NIVEL)
  verifica('Q6', `durante a queda, o Edge continua guardando as leituras (cerca de 1 por minuto)`, guardadas.nivel >= QUEDA_MIN - 1 && guardadas.valvula >= QUEDA_MIN - 1, `nível ${guardadas.nivel}, válvula ${guardadas.valvula} em ${QUEDA_MIN} min`)
  verifica('Q7', 'durante a queda, a Central fica sem as leituras novas', ultimaCentral < t0 + 90000, `última na Central às ${hora(ultimaCentral)}`)

  // --- a volta
  docker('network', 'connect', '--alias', 'edge', REDE_CENTRAL, EDGE_CONTAINER)
  desconectado = false
  const tv = Date.now()
  console.log(`\nconexão de volta às ${hora(tv)}`)
  const voltou = await esperar(async () => (await edgeAtivo(e)) === true, 180000)
  verifica('V1', 'o Edge reconecta à Central', voltou, `${Math.round((Date.now() - tv) / 1000)} s`)
  const sincronizou = await esperar(async () => (await naCentral(NIVEL, t0, t1)).length >= guardadas.nivel, 300000)
  const tsNivel = await naCentral(NIVEL, t0, t1)
  const tsValvula = await naCentral(VALVULA, t0, t1)
  verifica('V2', 'as leituras do período da queda chegam à Central, com a hora em que foram medidas', sincronizou && tsValvula.length >= guardadas.valvula,
    `nível ${tsNivel.length}/${guardadas.nivel}, válvula ${tsValvula.length}/${guardadas.valvula}, em ${Math.round((Date.now() - tv) / 1000)} s`)
  const maiorBuraco = tsNivel.reduce((m, ts, i) => i ? Math.max(m, ts - tsNivel[i - 1]) : m, 0)
  verifica('V3', 'sem buraco na série da Central: o maior intervalo entre leituras do período fica perto de 1 min', tsNivel.length > 1 && maiorBuraco <= 3 * 60000, `${Math.round(maiorBuraco / 1000)} s`)
  const rpcDepois = await T('POST', `/api/plugins/rpc/twoway/${VALVULA.id}`, { method: 'getState', params: {}, timeout: 10000 })
  verifica('V4', 'com a conexão de volta, o comando da Central chega de novo à válvula pelo Edge', rpcDepois.status === 200, `HTTP ${rpcDepois.status} ${JSON.stringify(rpcDepois.json)}`)
} finally {
  if (desconectado) { try { docker('network', 'connect', '--alias', 'edge', REDE_CENTRAL, EDGE_CONTAINER) } catch (err) { console.log('aviso: reconectar o Edge:', err.message) } }
  try { docker('rm', '-f', PROXY) } catch {}
  if (usuario) await T('DELETE', '/api/user/' + usuario.id.id)
}

const pasta = join(AQUI, 'resultados')
mkdirSync(pasta, { recursive: true })
writeFileSync(join(pasta, `39-edge-pantanal-${new Date().toISOString().replace(/[:.]/g, '-')}.json`), JSON.stringify(resultados, null, 2))
const testes = resultados.filter(r => !r.info)
console.log(`\n${testes.filter(r => r.ok).length}/${testes.length} PASS`)
