// Agendamento de atuação (caminho B da pesquisa pesquisa-agendamento-atuadores-edge.md), só pela API, sem tela nova
// no Embrapa I/O. Usa o Scheduler do ThingsBoard PE: um evento "sendRpcRequest" manda setValve à válvula da Fazenda
// Nhumirim numa hora marcada. Duas perguntas:
//
//   G. Governança: com o papel Relatórios (SCHEDULER_EVENT em todo Responsável), quem consegue agendar o quê?
//      O Responsável não tem RPC_CALL (testar.mjs P4). Se o agendamento dele mexer na válvula, o Scheduler é um
//      caminho de comando que passa por fora da regra "comando só pela chave de aplicação".
//   E. Edge: um evento atribuído ao Edge01 dispara com o Edge sem a Central? O resultado volta à Central depois?
//
//   node 41-agendamento-edge.mjs                só G (rápido, sem cortar a rede)
//   node 41-agendamento-edge.mjs --edge         G e E (corta a rede do Edge com a Central por uns 4 min)
//
// Pré-requisitos: Edge01 na Embrapa Pantanal (39 --preparar) e o simulador com "broker": "edge" na válvula.
import { execFileSync } from 'node:child_process'
import { writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { T, call, list, page, sleep } from '../rbac/lib.mjs'

const AQUI = dirname(fileURLToPath(import.meta.url))
const EDGE = process.argv.includes('--edge')
const VALVULA = { id: 'd91af2f0-805a-11f1-8437-03b581bdbdfe', nome: 'Valvula_Agua_Remota_Pantanal_01' }
const EDGE_NOME = 'Edge01'
const EDGE_CONTAINER = 'thingsboard_edge-edge-1'
const REDE_CENTRAL = 'io_thingsboard'
const FUSO = 'America/Campo_Grande'
const RESP = 'pesquisador.pantanal@embrapa.br' // Responsável da Fazenda Nhumirim
const EQUIPE = 'integrante.pantanal@embrapa.br'
const OUTRA = 'pesquisador.gadodecorte@embrapa.br' // Responsável de outra Unidade

const resultados = []
const verifica = (id, texto, ok, detalhe = '') => { resultados.push({ id, texto, ok, detalhe }); console.log(`${ok ? 'PASS' : 'FALHA'} ${id} — ${texto}${detalhe ? ' | ' + detalhe : ''}`) }
const info = (id, texto, detalhe) => { resultados.push({ id, texto, info: true, detalhe }); console.log(`INFO ${id} — ${texto} | ${detalhe}`) }
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim()
const sql = q => docker('exec', 'thingsboard_edge-db-1', 'psql', '-U', 'edge', '-d', 'edge', '-At', '-c', q)
const hora = ts => new Date(ts).toLocaleTimeString('pt-BR', { timeZone: FUSO })
const esperar = async (cond, ms, passo = 3000) => { const fim = Date.now() + ms; while (Date.now() < fim) { if (await cond()) return true; await sleep(passo) } return false }
const resumo = r => `HTTP ${r.status}${r.status === 200 ? '' : ' ' + ((r.json && r.json.message) || '').slice(0, 120)}`

const sessao = async email => {
  const u = list(await T('GET', `/api/user/users?pageSize=10&page=0&textSearch=${encodeURIComponent(email)}`)).find(x => x.email === email)
  const token = (await T('GET', `/api/user/${u.id.id}/token`)).json.token
  return (method, path, body) => call(method, path, 'Bearer ' + token, body)
}
const evento = (nome, aberta, inicio) => ({
  name: nome,
  type: 'sendRpcRequest',
  enabled: true,
  // é este originatorId (o do evento) que vira o originador da mensagem; o de configuration sozinho deixa o
  // próprio evento como originador e o nó "RPC Call Request" recusa ("originator is not a device")
  originatorId: { entityType: 'DEVICE', id: VALVULA.id },
  schedule: { timezone: FUSO, startTime: inicio },
  configuration: {
    originatorId: { entityType: 'DEVICE', id: VALVULA.id },
    msgType: 'RPC_CALL_FROM_SERVER_TO_DEVICE',
    msgBody: { method: 'setValve', params: { open: aberta } },
    metadata: { oneway: true, timeout: 5000, persistent: false }
  }
})
// último valveOpen na Central e no banco do Edge
const naCentral = async () => {
  const r = ((await T('GET', `/api/plugins/telemetry/DEVICE/${VALVULA.id}/values/timeseries?keys=valveOpen`)).json || {}).valveOpen || []
  return r[0] ? { ts: r[0].ts, aberta: String(r[0].value) === 'true' } : { ts: 0 }
}
const historicoCentral = async (inicio, fim) => (((await T('GET', `/api/plugins/telemetry/DEVICE/${VALVULA.id}/values/timeseries?keys=valveOpen&startTs=${inicio}&endTs=${fim}&limit=1000`)).json || {}).valveOpen || [])
  .map(p => ({ ts: p.ts, aberta: String(p.value) === 'true' }))
const noEdge = desde => sql(`select t.ts, t.bool_v from ts_kv t join key_dictionary k on k.key_id = t.key where t.entity_id = '${VALVULA.id}' and k.key = 'valveOpen' and t.ts > ${desde} order by t.ts`)
  .split('\n').filter(Boolean).map(l => { const [ts, b] = l.split('|'); return { ts: Number(ts), aberta: b === 't' } })
const edgeAtivo = async e => (((await T('GET', `/api/plugins/telemetry/EDGE/${e.id.id}/values/attributes/SERVER_SCOPE?keys=active`)).json || []).find(x => x.key === 'active') || {}).value

const criados = [] // ids de eventos para apagar no fim
let desconectado = false
const estadoInicial = await naCentral()
console.log(`válvula agora: ${estadoInicial.aberta ? 'aberta' : 'fechada'} (leitura das ${hora(estadoInicial.ts)})`)

try {
  // ---------------- G. governança, na Central
  const resp = await sessao(RESP)
  const equipe = await sessao(EQUIPE)
  const outra = await sessao(OUTRA)

  // cria um agendamento para daqui a 15 s, invertendo a válvula, e espera 60 s para ver se ela mudou
  const dispara = async (quem, nome) => {
    const atual = await naCentral()
    const t = Date.now()
    const r = await quem('POST', '/api/schedulerEvent', evento(nome, !atual.aberta, t + 15000))
    if (r.status === 200) criados.push(r.json.id.id)
    const mexeu = r.status === 200 && await esperar(async () => { const s = await naCentral(); return s.ts > t && s.aberta === !atual.aberta }, 60000)
    return { r, mexeu, quando: mexeu ? hora((await naCentral()).ts) : '' }
  }
  const c = await dispara(T, 'teste41 controle')
  verifica('G0', 'controle: o mesmo agendamento, criado pela equipe técnica, mexe na válvula', c.mexeu, `${resumo(c.r)}; ${c.mexeu ? 'mudou às ' + c.quando : 'não mudou em 60 s'}`)
  const g = await dispara(resp, 'teste41 Responsável')
  const r1 = g.r
  info('G1', 'o Responsável da Fazenda Nhumirim agenda um setValve na válvula da própria localidade', resumo(r1))
  verifica('G2', 'o agendamento do Responsável NÃO mexe na válvula (ele não tem RPC_CALL; comando só pela chave de aplicação)', !g.mexeu,
    g.mexeu ? `mudou às ${g.quando}: o Scheduler passa por fora do RPC_CALL` : 'não mudou em 60 s')
  const o = await dispara(outra, 'teste41 outra Unidade')
  info('G3a', 'Responsável de outra Unidade cria agendamento apontando para a válvula do Pantanal', resumo(o.r))
  verifica('G3', 'o agendamento de outra Unidade não mexe na válvula do Pantanal', !o.mexeu, o.mexeu ? `mudou às ${o.quando}` : 'não mudou em 60 s')
  const mexeu = c.mexeu || g.mexeu || o.mexeu
  const r4 = await equipe('POST', '/api/schedulerEvent', evento('teste41 Equipe', true, Date.now() + 600000))
  if (r4.status === 200) criados.push(r4.json.id.id)
  verifica('G4', 'integrante da Equipe não agenda nada (sem o papel Relatórios)', r4.status === 403, resumo(r4))

  const e = list(await T('GET', '/api/edges' + page)).find(x => x.name === EDGE_NOME)
  if (!e) throw new Error('Edge01 não encontrado')
  if (r1.status === 200) {
    const r5 = await resp('POST', `/api/edge/${e.id.id}/schedulerEvent/${r1.json.id.id}`)
    verifica('G5', 'o Responsável não leva o agendamento para o Edge (não lê o Edge, que expõe chave e segredo)', r5.status === 403 || r5.status === 404, resumo(r5))
  }
  const vistos = list(await outra('GET', '/api/schedulerEvents')).filter(x => String(x.name).startsWith('teste41 Responsável'))
  verifica('G6', 'Responsável de outra Unidade não vê os agendamentos do Pantanal', vistos.length === 0, `${vistos.length} visto(s)`)
  // volta a válvula ao estado do começo, se o G2 a mexeu
  if (mexeu && (await naCentral()).aberta !== estadoInicial.aberta) await T('POST', `/api/plugins/rpc/twoway/${VALVULA.id}`, { method: 'setValve', params: { open: estadoInicial.aberta }, timeout: 10000 })
  for (const id of criados.splice(0)) await T('DELETE', `/api/schedulerEvent/${id}`)

  // ---------------- E. evento atribuído ao Edge, disparando sem a Central
  if (EDGE) {
    const antes = await naCentral()
    const alvoE = !antes.aberta
    const disparo = Date.now() + 150000 // dá tempo de o evento chegar ao Edge e de a rede cair antes
    const ev = (await T('POST', '/api/schedulerEvent', evento('teste41 Edge', alvoE, disparo))).json
    criados.push(ev.id.id)
    const atr = await T('POST', `/api/edge/${e.id.id}/schedulerEvent/${ev.id.id}`)
    verifica('E1', 'a equipe técnica (administrador do tenant) atribui o agendamento ao Edge01', atr.status === 200, `${resumo(atr)}; dispara às ${hora(disparo)}`)
    const chegou = await esperar(async () => sql(`select count(*) from scheduler_event where id = '${ev.id.id}';`) === '1', 60000)
    verifica('E2', 'o agendamento chega ao banco do Edge', chegou)

    docker('network', 'disconnect', REDE_CENTRAL, EDGE_CONTAINER)
    desconectado = true
    const t0 = Date.now()
    console.log(`queda às ${hora(t0)}; o evento dispara às ${hora(disparo)}`)
    info('E3', 'a Central percebe a queda (atributo active)', (await esperar(async () => (await edgeAtivo(e)) === false, 120000)) ? `em ${Math.round((Date.now() - t0) / 1000)} s` : 'não marcou em 2 min')
    if (disparo + 60000 > Date.now()) await sleep(disparo + 60000 - Date.now())
    const mudouNoEdge = noEdge(disparo - 5000).find(p => p.aberta === alvoE)
    verifica('E4', 'sem a Central, o Edge dispara o agendamento e a válvula muda (leitura no banco do Edge)', !!mudouNoEdge,
      mudouNoEdge ? `${alvoE ? 'aberta' : 'fechada'} às ${hora(mudouNoEdge.ts)} (${Math.round((mudouNoEdge.ts - disparo) / 1000)} s depois da hora marcada)` : 'nenhuma mudança no Edge')
    const t1 = Date.now()
    const naCentralDurante = (await naCentral()).ts
    verifica('E5', 'durante a queda, a Central não recebe a mudança', naCentralDurante < t0 + 90000, `última na Central às ${hora(naCentralDurante)}`)

    docker('network', 'connect', '--alias', 'edge', REDE_CENTRAL, EDGE_CONTAINER)
    desconectado = false
    const tv = Date.now()
    await esperar(async () => (await edgeAtivo(e)) === true, 180000, 5000)
    const sincronizou = mudouNoEdge && await esperar(async () => (await historicoCentral(t0, t1)).some(p => p.ts === mudouNoEdge.ts && p.aberta === alvoE), 300000, 5000)
    verifica('E6', 'com a volta da conexão, a mudança chega à Central com a hora em que aconteceu', !!sincronizou, `${Math.round((Date.now() - tv) / 1000)} s depois de reconectar`)
    // com o Edge fora, um disparo da própria Central não chegaria à válvula; a mudança vista no E4 só pode ser do Edge
    const transicoes = (await historicoCentral(antes.ts + 1, Date.now())).filter(p => p.aberta === alvoE).length
    info('E7', 'leituras com a válvula no estado agendado, na Central, depois da volta', String(transicoes))
  }
} finally {
  if (desconectado) { try { docker('network', 'connect', '--alias', 'edge', REDE_CENTRAL, EDGE_CONTAINER) } catch (err) { console.log('aviso: reconectar o Edge:', err.message) } }
  for (const id of criados) await T('DELETE', `/api/schedulerEvent/${id}`)
  const agora = await naCentral()
  if (agora.aberta !== estadoInicial.aberta) {
    const r = await T('POST', `/api/plugins/rpc/twoway/${VALVULA.id}`, { method: 'setValve', params: { open: estadoInicial.aberta }, timeout: 10000 })
    console.log(`válvula de volta a ${estadoInicial.aberta ? 'aberta' : 'fechada'}: HTTP ${r.status}`)
  }
}

const pasta = join(AQUI, 'resultados')
mkdirSync(pasta, { recursive: true })
writeFileSync(join(pasta, `41-agendamento-edge-${new Date().toISOString().replace(/[:.]/g, '-')}.json`), JSON.stringify(resultados, null, 2))
const testes = resultados.filter(r => !r.info)
console.log(`\n${testes.filter(r => r.ok).length}/${testes.length} PASS`)
