// Prova de conceito: um painel do PROJETO com sensores das três Unidades (Cerrado, Pampa e Pantanal).
//
// Um grupo do ThingsBoard só aceita entidades do mesmo dono, então o projeto não vira um grupo único. Mas o
// tenant pode compartilhar o grupo de uma Unidade com um grupo de usuários de outra. O modelo testado:
//   - em cada Unidade do projeto, um grupo de dispositivos "PRJ · <unix>" com os sensores dela vinculados ao
//     projeto e um grupo de usuários "PRJ · <unix>" com os integrantes do projeto que são dessa Unidade;
//   - cada grupo de dispositivos é compartilhado com os grupos de usuários das três Unidades, com o papel
//     "Laboratório · Leitura" (lê dados e atributos, sem comando);
//   - em cada Unidade, um grupo de painéis "PRJ · <unix> · Painéis", lido pelos grupos de usuários do projeto
//     das três Unidades e com criação ("Laboratório · Edição") só para os Responsáveis daquela Unidade.
//     (Um grupo de painéis do tenant não serve: usuário de Unidade não cria painel do tenant, 403 em CREATE.)
// Depois o pesquisador do Pantanal cria o painel pela mesma rota do MCP (/iot/dashboards), sem mudar código.
//   node 35-painel-do-projeto.mjs            monta, cria o painel e confere
//   node 35-painel-do-projeto.mjs --limpar   apaga o painel, os grupos e os compartilhamentos da PoC
import { writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { T, call, list, page, must } from '../rbac/lib.mjs'
import { login } from './_login.mjs'
import { abrir, sleep } from './_navegador.mjs'

const UNIX = 'pecuaria-corte'
const SUF = ' (PoC)'
const API = 'http://localhost:8090'
const SENSORES = ['Estacao_Meteorologica_Cerrado_01', 'Sensor_Rumen_Cerrado_11', 'Balanca_Passagem_Pampa_03', 'Colar_GPS_Pampa_07',
  'Sensor_Solo_Pastagem_Pampa_04', 'Medidor_Nivel_Reservatorio_Pantanal_02', 'Valvula_Agua_Remota_Pantanal_01']
// integrantes do projeto; "edita" = Responsável por localidade com sensor no projeto
const MEMBROS = [
  { email: 'pesquisador.cerrado@embrapa.br', edita: true },
  { email: 'pesquisador.pampa@embrapa.br', edita: true },
  { email: 'pesquisador.pantanal@embrapa.br', edita: true },
  { email: 'integrante.pantanal@embrapa.br', edita: false }
]
const DE_FORA = 'pesquisador.pavap@embrapa.br' // mesma Unidade do Cerrado, fora do projeto
const TITULO = 'Pecuária de Corte Integrada · Três biomas'

const resultados = []
const verifica = (id, texto, ok, detalhe) => {
  resultados.push({ id, texto, ok, detalhe })
  console.log(`${ok ? 'PASS' : 'FALHA'} ${id} — ${texto}${detalhe ? ' | ' + detalhe : ''}`)
}

// ---------- dados do ThingsBoard
const todos = list(await T('GET', '/api/deviceInfos/all' + page + '&includeCustomers=true'))
const disp = Object.fromEntries(SENSORES.map(n => [n, todos.find(d => d.name === n)]))
if (SENSORES.some(n => !disp[n])) throw new Error('sensor não encontrado: ' + SENSORES.filter(n => !disp[n]).join(', '))
const tenantId = disp[SENSORES[0]].tenantId
const unidades = [...new Set(SENSORES.map(n => disp[n].ownerId.id))]
const usuarios = list(await T('GET', '/api/user/users' + page))
const usuario = email => usuarios.find(u => u.email === email)
const nomeGrupo = `PRJ · ${UNIX}${SUF}`
const nomePaineis = `PRJ · ${UNIX} · Painéis${SUF}`
const nomeEdicao = `PRJ · ${UNIX} · Edição${SUF}`
const grupoDe = async (ownerType, ownerId, type, name) =>
  list(await T('GET', `/api/entityGroups/${ownerType}/${ownerId}/${type}${page}`)).find(g => g.name === name)

if (process.argv.includes('--limpar')) {
  for (const owner of [...unidades.map(id => ['CUSTOMER', id]), ['TENANT', tenantId.id]]) {
    for (const type of ['DASHBOARD', 'DEVICE', 'USER']) {
      for (const name of [nomeGrupo, nomePaineis, nomeEdicao]) {
        const g = await grupoDe(owner[0], owner[1], type, name)
        if (!g) continue
        if (type === 'DASHBOARD') for (const d of list(await T('GET', `/api/entityGroup/${g.id.id}/entities${page}`))) console.log('  apaga painel', d.id.id, (await T('DELETE', `/api/dashboard/${d.id.id}`)).status)
        console.log('  apaga grupo', type, name, (await T('DELETE', `/api/entityGroup/${g.id.id}`)).status)
      }
    }
  }
  process.exit(0)
}

const papel = async nome => list(await T('GET', '/api/roles' + page + '&type=GROUP')).find(r => r.name === nome)
const LEITURA = await papel('Laboratório · Leitura'), EDICAO = await papel('Laboratório · Edição')
const garanteGrupo = async (ownerType, ownerId, type, name) =>
  (await grupoDe(ownerType, ownerId, type, name)) || must(await T('POST', '/api/entityGroup', { name, type, ownerId: { entityType: ownerType, id: ownerId } }), 'grupo ' + name)
const permissoes = async ug => list(await T('GET', `/api/userGroup/${ug.id.id}/groupPermissions`))
const garantePermissao = async (role, ug, eg) => {
  const ja = (await permissoes(ug)).some(p => p.roleId.id === role.id.id && p.entityGroupId && p.entityGroupId.id === eg.id.id)
  if (!ja) must(await T('POST', '/api/groupPermission', { roleId: role.id, userGroupId: ug.id, entityGroupId: eg.id, entityGroupType: eg.type }), 'permissão')
}

// ---------- 1. montagem (o que o backend faria ao vincular sensor ou mudar a equipe)
const porUnidade = {}
for (const u of unidades) {
  const dg = await garanteGrupo('CUSTOMER', u, 'DEVICE', nomeGrupo)
  const ids = SENSORES.filter(n => disp[n].ownerId.id === u).map(n => disp[n].id.id)
  await T('POST', `/api/entityGroup/${dg.id.id}/addEntities`, ids)
  const membros = MEMBROS.filter(m => usuario(m.email) && usuario(m.email).customerId.id === u)
  const ug = await garanteGrupo('CUSTOMER', u, 'USER', nomeGrupo)
  if (membros.length) await T('POST', `/api/entityGroup/${ug.id.id}/addEntities`, membros.map(m => usuario(m.email).id.id))
  const editores = membros.filter(m => m.edita)
  const ue = await garanteGrupo('CUSTOMER', u, 'USER', nomeEdicao)
  if (editores.length) await T('POST', `/api/entityGroup/${ue.id.id}/addEntities`, editores.map(m => usuario(m.email).id.id))
  const pg = await garanteGrupo('CUSTOMER', u, 'DASHBOARD', nomePaineis)
  porUnidade[u] = { dg, ug, ue, pg, sensores: ids.length, membros: membros.map(m => m.email.split('@')[0]) }
}
for (const u of unidades) {
  for (const v of unidades) {
    await garantePermissao(LEITURA, porUnidade[v].ug, porUnidade[u].dg)
    await garantePermissao(LEITURA, porUnidade[v].ug, porUnidade[u].pg)
  }
  await garantePermissao(EDICAO, porUnidade[u].ue, porUnidade[u].pg)
}
// o painel do teste é criado pelo pesquisador do Pantanal, no grupo de painéis do projeto da Unidade dele
const paineis = porUnidade[disp.Medidor_Nivel_Reservatorio_Pantanal_02.ownerId.id].pg
verifica('M1', 'grupos e compartilhamentos montados nas três Unidades', unidades.length === 3,
  unidades.map(u => `${porUnidade[u].sensores} sensores, ${porUnidade[u].membros.join('+')}`).join(' | '))

// ---------- 2. o que cada pessoa vê no ThingsBoard, com o próprio token
const tokenTb = async email => must(await T('GET', `/api/user/${usuario(email).id.id}/token`), 'token ' + email).token
const comoPessoa = async (email, method, path, body) => call(method, path, 'Bearer ' + await tokenTb(email), body)
for (const m of MEMBROS) {
  const nome = m.email.split('@')[0]
  const leu = []
  for (const n of SENSORES) {
    const r = await comoPessoa(m.email, 'GET', `/api/plugins/telemetry/DEVICE/${disp[n].id.id}/values/timeseries`)
    if (r.status === 200 && r.json && Object.keys(r.json).length) leu.push(n)
  }
  verifica(`L-${nome}`, `${nome} lê no ThingsBoard a última telemetria dos 7 sensores do projeto`, leu.length === 7, `${leu.length}/7`)
}
const valvula = disp.Valvula_Agua_Remota_Pantanal_01.id.id
const rpc = await comoPessoa('pesquisador.cerrado@embrapa.br', 'POST', `/api/plugins/rpc/twoway/${valvula}`, { method: 'getState', params: {}, timeout: 3000 })
verifica('R1', 'o pesquisador do Cerrado não comanda a válvula do Pantanal pelo compartilhamento', rpc.status === 403, String(rpc.status))
const fora = await comoPessoa(DE_FORA, 'GET', `/api/plugins/telemetry/DEVICE/${disp.Medidor_Nivel_Reservatorio_Pantanal_02.id.id}/values/timeseries`)
verifica('F1', 'quem é da Unidade do Cerrado mas não é do projeto não lê o sensor do Pantanal', fora.status === 403, String(fora.status))

// ---------- 3. o pesquisador do Pantanal cria o painel do projeto pela rota do MCP
const sessoes = {}
const io = async (email, method, path, body) => {
  sessoes[email] ||= (await login(email)).token
  const r = await fetch(API + path, { method, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + sessoes[email] }, body: body === undefined ? undefined : JSON.stringify(body) })
  const t = await r.text(); let j = null; try { j = JSON.parse(t) } catch {}
  return { status: r.status, json: j, text: t }
}
const PANTANAL = 'pesquisador.pantanal@embrapa.br'
const sensoresMcp = await io(PANTANAL, 'GET', '/iot/sensors')
const vistos = ((sensoresMcp.json && (sensoresMcp.json.sensors || sensoresMcp.json)) || []).map(s => s.name)
verifica('C1', 'pela rota do MCP, o pesquisador do Pantanal enxerga os 7 sensores do projeto', SENSORES.every(n => vistos.includes(n)), `${SENSORES.filter(n => vistos.includes(n)).length}/7`)
const id = n => disp[n].id.id
const spec = {
  title: TITULO, period: '24h',
  blocks: [
    { type: 'latest_value', title: 'Cerrado · Temperatura do ar', sources: [{ deviceId: id('Estacao_Meteorologica_Cerrado_01'), keys: ['temperature'] }] },
    { type: 'latest_value', title: 'Pampa · Último peso', sources: [{ deviceId: id('Balanca_Passagem_Pampa_03'), keys: ['weight'] }] },
    { type: 'latest_value', title: 'Pantanal · Nível do reservatório', sources: [{ deviceId: id('Medidor_Nivel_Reservatorio_Pantanal_02'), keys: ['level'] }] },
    { type: 'time_series', title: 'Temperatura do ar (Cerrado) e do solo (Pampa)', sources: [{ deviceId: id('Estacao_Meteorologica_Cerrado_01'), keys: ['temperature'] }, { deviceId: id('Sensor_Solo_Pastagem_Pampa_04'), keys: ['soilTemperature'] }] },
    { type: 'time_series', title: 'Pantanal · Nível e vazão do reservatório', sources: [{ deviceId: id('Medidor_Nivel_Reservatorio_Pantanal_02'), keys: ['level', 'flow'] }] },
    { type: 'time_series', title: 'Atividade ruminal (Cerrado) e velocidade do colar (Pampa)', sources: [{ deviceId: id('Sensor_Rumen_Cerrado_11'), keys: ['activity'] }, { deviceId: id('Colar_GPS_Pampa_07'), keys: ['speed'] }] }
  ]
}
const existentes = list(await T('GET', `/api/entityGroup/${paineis.id.id}/entities${page}`))
let painelId = existentes.length ? existentes[0].id.id : null
if (!painelId) {
  const previa = await io(PANTANAL, 'POST', '/iot/dashboards', { spec, groupId: paineis.id.id, dryRun: true })
  verifica('C2', 'prévia do painel do projeto no grupo de painéis do projeto', previa.status === 200 && previa.json && previa.json.dryRun, `${previa.status} ${previa.status === 200 ? '' : previa.text.slice(0, 200)}`)
  const r = await io(PANTANAL, 'POST', '/iot/dashboards', { spec, groupId: paineis.id.id })
  painelId = r.json && r.json.id
  verifica('C3', 'o painel do projeto é criado em nome do pesquisador do Pantanal', r.status === 200 && !!painelId, `${r.status} ${r.status === 200 ? '' : r.text.slice(0, 200)}`)
} else verifica('C3', 'o painel do projeto já existe (rodada anterior)', true, painelId)

// ---------- 4. quem vê e quem altera
if (painelId) {
  for (const m of MEMBROS) {
    const nome = m.email.split('@')[0]
    const r = await comoPessoa(m.email, 'GET', `/api/dashboard/${painelId}`)
    verifica(`V-${nome}`, `${nome} abre o painel do projeto`, r.status === 200, String(r.status))
  }
  const naoVe = await comoPessoa(DE_FORA, 'GET', `/api/dashboard/${painelId}`)
  verifica('V-fora', 'quem não é do projeto não abre o painel', naoVe.status === 403, String(naoVe.status))
  const altera = await io('integrante.pantanal@embrapa.br', 'PUT', `/iot/dashboards/${painelId}`, { spec: { ...spec, title: spec.title + ' (alterado)' }, dryRun: true })
  verifica('E1', 'o integrante da Equipe não altera o painel do projeto', altera.status === 403, String(altera.status))
  const lista = await io('pesquisador.cerrado@embrapa.br', 'GET', `/iot/projects/${UNIX}/dashboards`)
  const titulos = ((lista.json && lista.json.dashboards) || []).map(d => d.title)
  verifica('A1', 'a aba Painéis do Embrapa I/O lista o painel do projeto para o Cerrado', titulos.includes(TITULO), titulos.join(' | '))

  // print: o pesquisador do Pampa abre o painel do projeto no ThingsBoard pelo botão "Abrir"
  const nav = await abrir('pesquisador.pampa@embrapa.br')
  try {
    const sessao = await io('pesquisador.pampa@embrapa.br', 'POST', '/iot/thingsboard/session', { target: { type: 'dashboard', id: painelId } })
    if (sessao.status === 200) {
      await nav.send('Page.navigate', { url: sessao.json.url })
      const abriu = await nav.esperar(`location.pathname.includes('/dashboards/') && document.querySelectorAll('tb-widget, .tb-widget').length > 0`, 45000)
      await sleep(9000)
      await nav.print('69-pampa-painel-do-projeto-tres-biomas')
      verifica('P1', 'o pesquisador do Pampa abre o painel do projeto no ThingsBoard', abriu)
    } else verifica('P1', 'sessão do ThingsBoard pelo Embrapa I/O', false, String(sessao.status))
  } finally { nav.fechar() }
}

const pasta = join(dirname(fileURLToPath(import.meta.url)), 'resultados')
mkdirSync(pasta, { recursive: true })
writeFileSync(join(pasta, `35-painel-do-projeto-${new Date().toISOString().replace(/[:.]/g, '-')}.json`), JSON.stringify(resultados, null, 2))
console.log(`\n${resultados.filter(r => r.ok).length}/${resultados.length} PASS`)
