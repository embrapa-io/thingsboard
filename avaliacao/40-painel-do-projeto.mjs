// OBSOLETO: o painel do projeto foi retirado em 06/12/2026 (ADR 0002 do backend) e este teste falha no código atual.
// Fica como evidência do que foi testado (28/28 em 04/12), citado no ADR 0001.
// Painel do projeto, implementado (branch painel-do-projeto no backend, no dashboard e no MCP).
// O Embrapa I/O mantém no ThingsBoard, em cada Unidade do projeto, os grupos "Projeto · <unix>" (dispositivos,
// integrantes, Edição e Painéis) e os compartilhamentos de leitura entre as Unidades (helper/iotProjectShare.js).
// O teste:
//   1. pede a sincronização e confere os grupos nas três Unidades;
//   2. confere quem lê os sensores do projeto e quem não lê, e que o compartilhamento não dá comando;
//   3. confere que a aba Disponíveis continua mostrando só as localidades da própria pessoa;
//   4. o pesquisador do Pantanal cria, sem dizer o grupo, um painel comparativo com o Cerrado: ele vai para o
//      grupo do projeto; com o grupo de uma localidade, a criação é recusada;
//   5. a aba Painéis lista o painel do projeto para todos, editável só para a Unidade dona;
//   6. uma pessoa que entra na equipe passa a ler e, ao sair, deixa de ler (sem desvincular nada);
//   7. print da aba Painéis do pesquisador do Cerrado (img/105).
//   node 40-painel-do-projeto.mjs            roda e apaga o painel do teste no fim
//   node 40-painel-do-projeto.mjs --manter   deixa o painel do teste
import { writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { T, call, list, page, must, sleep } from '../rbac/lib.mjs'
import { login } from './_login.mjs'
import { abrir } from './_navegador.mjs'

const AQUI = dirname(fileURLToPath(import.meta.url))
const API = 'http://localhost:8090'
const UNIX = 'pecuaria-corte'
const ANALISTA = 'analista.ti@embrapa.br'
const CERRADO = 'pesquisador.gadodecorte@embrapa.br'
const PAMPA = 'pesquisador.pecuariasul@embrapa.br'
const PANTANAL = 'pesquisador.pantanal@embrapa.br'
const VISITANTE = 'pesquisador.pavap@embrapa.br' // Gado de Corte, fora do projeto; entra e sai da equipe no passo 6
const TITULO = 'Água e chuva · Pantanal × Cerrado (teste 40)'
const SENSORES = ['Estacao_Meteorologica_Cerrado_01', 'Sensor_Rumen_Cerrado_11', 'Balanca_Passagem_Pampa_03', 'Colar_GPS_Pampa_07',
  'Sensor_Solo_Pastagem_Pampa_04', 'Medidor_Nivel_Reservatorio_Pantanal_02', 'Valvula_Agua_Remota_Pantanal_01']
const CACHE_MS = 35000 // o backend guarda o escopo de cada pessoa por 30 s

const resultados = []
const verifica = (id, texto, ok, detalhe = '') => { resultados.push({ id, texto, ok, detalhe }); console.log(`${ok ? 'PASS' : 'FALHA'} ${id} — ${texto}${detalhe ? ' | ' + detalhe : ''}`) }
const info = (id, texto, detalhe) => { resultados.push({ id, texto, info: true, detalhe }); console.log(`INFO ${id} — ${texto} | ${detalhe}`) }

const sessoes = {}
const io = async (email, method, path, body) => {
  sessoes[email] ||= (await login(email)).token
  const r = await fetch(API + path, { method, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + sessoes[email] }, body: body === undefined ? undefined : JSON.stringify(body) })
  const t = await r.text(); let j = null; try { j = JSON.parse(t) } catch {}
  return { status: r.status, json: j, text: t }
}
const usuarios = list(await T('GET', '/api/user/users' + page))
const usuario = email => usuarios.find(u => u.email === email)
const tokenTb = async email => must(await T('GET', `/api/user/${usuario(email).id.id}/token`), 'token ' + email).token
const comoPessoa = async (email, method, path, body) => call(method, path, 'Bearer ' + await tokenTb(email), body)
const todos = list(await T('GET', '/api/deviceInfos/all' + page + '&includeCustomers=true'))
const disp = Object.fromEntries(SENSORES.map(n => [n, todos.find(d => d.name === n)]))
const id = n => disp[n].id.id
const lidos = async email => {
  let n = 0
  for (const s of SENSORES) {
    const r = await comoPessoa(email, 'GET', `/api/plugins/telemetry/DEVICE/${id(s)}/values/timeseries`)
    if (r.status === 200 && r.json && Object.keys(r.json).length) n++
  }
  return n
}
const equipe = async () => {
  const p = ((await io(ANALISTA, 'GET', '/projects')).json || []).find(x => x.unix === UNIX)
  return p ? p.team.map(m => ({ email: m.email, role: m.role })) : []
}
const sincronizar = async () => io(ANALISTA, 'POST', `/iot/projects/${UNIX}/share/sync`)

const timeOriginal = await equipe()
const MEMBROS = timeOriginal.map(m => m.email).filter(e => usuario(e))
let painelId = null

try {
  // ---------- 1. sincronização
  const s = await sincronizar()
  const unidades = (s.json && s.json.units) || []
  // as três Unidades com sensor e a Embrapa Sede, do analista de TI (só integrante, sem sensor)
  const sede = unidades.find(u => u.unit === 'Embrapa Sede')
  verifica('S1', 'a sincronização monta os grupos do projeto nas três Unidades com sensor e na Embrapa Sede, do analista',
    s.status === 200 && unidades.length === 4 && unidades.filter(u => u.devices > 0).length === 3 && !!sede && sede.devices === 0 && sede.members === 1,
    unidades.map(u => `${u.unit}: ${u.devices} sensores, ${u.members} integrantes, ${u.editors} na Edição`).join(' | '))
  const editores = unidades.reduce((a, u) => a + u.editors, 0)
  verifica('S2', 'na Edição entram só os Responsáveis (os três pesquisadores; o analista não)', editores === 3, String(editores))
  const s2 = await sincronizar()
  verifica('S3', 'sincronizar de novo não muda nada (idempotente)', s2.status === 200 && s2.json.permissions.added === 0 && s2.json.permissions.removed === 0,
    JSON.stringify(s2.json && s2.json.permissions))

  // ---------- 2. quem lê
  for (const e of MEMBROS) verifica(`L-${e.split('@')[0]}`, `${e.split('@')[0]} lê os 7 sensores do projeto`, (await lidos(e)) === 7)
  const fora = await comoPessoa(VISITANTE, 'GET', `/api/plugins/telemetry/DEVICE/${id('Medidor_Nivel_Reservatorio_Pantanal_02')}/values/timeseries`)
  verifica('L-fora', 'quem não é do projeto não lê o sensor de outra Unidade', fora.status === 403, String(fora.status))
  const rpc = await comoPessoa(CERRADO, 'POST', `/api/plugins/rpc/twoway/${id('Valvula_Agua_Remota_Pantanal_01')}`, { method: 'getState', params: {}, timeout: 3000 })
  verifica('L-rpc', 'o compartilhamento não dá comando: o Cerrado não aciona a válvula do Pantanal', rpc.status === 403, String(rpc.status))

  // ---------- 3. aba Disponíveis
  await sleep(CACHE_MS)
  for (const e of [CERRADO, PAMPA, PANTANAL, ANALISTA]) {
    const r = await io(e, 'GET', `/iot/devices/assets/${UNIX}`)
    const l = Array.isArray(r.json) ? r.json : []
    verifica(`D-${e.split('@')[0]}`, `aba Disponíveis de ${e.split('@')[0]}: só as localidades em que é Responsável ou Equipe`, l.length === (e === ANALISTA ? 0 : 1), l.map(a => a.label || a.name).join(' | ') || '(nenhuma)')
  }

  // ---------- 4. criar o painel comparativo
  const spec = {
    title: TITULO, period: '7d',
    blocks: [
      { type: 'latest_value', title: 'Pantanal · Nível do reservatório', sources: [{ deviceId: id('Medidor_Nivel_Reservatorio_Pantanal_02'), keys: ['level'] }] },
      { type: 'latest_value', title: 'Cerrado · Chuva', sources: [{ deviceId: id('Estacao_Meteorologica_Cerrado_01'), keys: ['rainfall'] }] },
      { type: 'time_series', title: 'Nível do reservatório (Pantanal) e chuva (Cerrado)', sources: [{ deviceId: id('Medidor_Nivel_Reservatorio_Pantanal_02'), keys: ['level'] }, { deviceId: id('Estacao_Meteorologica_Cerrado_01'), keys: ['rainfall'] }] }
    ]
  }
  const grupos = (await io(PANTANAL, 'GET', '/iot/dashboards')).json.creatableGroups || []
  const local = grupos.find(g => !/^Projeto · /.test(g.name))
  const errado = await io(PANTANAL, 'POST', '/iot/dashboards', { spec, groupId: local && local.id, dryRun: true })
  verifica('C1', 'com o grupo de uma localidade, o painel com sensores do Cerrado é recusado', errado.status === 422 && errado.json && errado.json.code === 'IOT_DASHBOARD_PROJECT_REQUIRED', `${errado.status} ${errado.json && errado.json.code}`)
  const so = await io(PANTANAL, 'POST', '/iot/dashboards', { spec: { title: 'Só Pantanal (prévia)', period: '24h', blocks: [spec.blocks[0]] }, dryRun: true })
  verifica('C2', 'um painel só com sensores do Pantanal continua indo para o grupo da localidade', so.status === 200 && so.json.group && !/^Projeto · /.test(so.json.group.name), so.json && so.json.group && so.json.group.name)
  const criado = await io(PANTANAL, 'POST', '/iot/dashboards', { spec })
  painelId = criado.json && criado.json.id
  verifica('C3', 'sem dizer o grupo, o painel comparativo vai para o grupo do projeto da Embrapa Pantanal', criado.status === 200 && criado.json.group && criado.json.group.name === `Projeto · ${UNIX} · Painéis`, criado.json && criado.json.group && criado.json.group.name)

  // ---------- 5. aba Painéis
  if (painelId) {
    for (const e of MEMBROS) {
      const r = await io(e, 'GET', `/iot/projects/${UNIX}/dashboards`)
      const d = ((r.json && r.json.dashboards) || []).find(x => x.id === painelId)
      const deveEditar = e === PANTANAL
      verifica(`P-${e.split('@')[0]}`, `aba Painéis de ${e.split('@')[0]}: painel do projeto ${deveEditar ? 'editável' : 'só leitura'}`, !!d && d.project === true && d.unit === 'Embrapa Pantanal' && d.editable === deveEditar,
        d ? `project=${d.project}, unit=${d.unit}, editable=${d.editable}` : 'não listado')
    }
    const altera = await io(CERRADO, 'PUT', `/iot/dashboards/${painelId}`, { spec: { ...spec, title: TITULO + ' (alterado)' }, dryRun: true })
    verifica('P-altera', 'o pesquisador do Cerrado não altera o painel do Pantanal', altera.status === 403, String(altera.status))
    const kiosk = await io(PANTANAL, 'POST', `/iot/projects/${UNIX}/dashboards/${painelId}/kiosk`)
    verifica('P-tela', 'painel do projeto não tem link de tablet ou TV (é de uma localidade)', kiosk.status >= 400, String(kiosk.status))
  }

  // ---------- 6. entra e sai da equipe
  // o visitante pode já ler sensores da própria Unidade por um grupo de localidade (Equipe de Campo Grande):
  // ao sair do projeto ele volta exatamente ao que lia antes
  const leuAntes = await lidos(VISITANTE)
  const comVisitante = [...timeOriginal, { email: VISITANTE, role: 'Developer' }]
  must(await io(ANALISTA, 'POST', '/team', { unix: UNIX, team: comVisitante }), 'equipe com o visitante')
  await sleep(4000)
  await sincronizar() // espera a rodada que a mudança de equipe disparou terminar
  const leuDentro = await lidos(VISITANTE)
  verifica('T1', 'quem entra na equipe passa a ler os 7 sensores do projeto', leuDentro === 7, `${leuDentro}/7`)
  must(await io(ANALISTA, 'POST', '/team', { unix: UNIX, team: timeOriginal }), 'equipe original')
  await sleep(4000)
  await sincronizar()
  const leuFora = await lidos(VISITANTE)
  const outraUnidade = await comoPessoa(VISITANTE, 'GET', `/api/plugins/telemetry/DEVICE/${id('Medidor_Nivel_Reservatorio_Pantanal_02')}/values/timeseries`)
  verifica('T2', 'ao sair da equipe, volta a ler só o que lia antes e perde os sensores das outras Unidades', leuFora === leuAntes && outraUnidade.status === 403,
    `antes ${leuAntes}/7, dentro ${leuDentro}/7, depois ${leuFora}/7; medidor do Pantanal ${outraUnidade.status}`)
  const vinculosDepois = ((await io(ANALISTA, 'GET', `/iot/devices/linked/${UNIX}`)).json || []).length
  verifica('T3', 'a entrada e a saída não desvincularam nenhum sensor', vinculosDepois === 7, `${vinculosDepois} vinculados`)

  // ---------- 7. print: aba Painéis do pesquisador do Cerrado
  const nav = await abrir(CERRADO)
  try {
    await nav.inicio()
    await nav.vm(`typeof vm.projectIot === 'function' && typeof vm.projectTeam === 'function'`, `const p = (vm.projects || []).find(p => p.unix === ${JSON.stringify(UNIX)}); if (!p) return false; vm.projectIot(p); return true`)
    await nav.esperar(`!!document.querySelector('.iot-panel')`)
    await nav.esperar(`(window.__vm(vm => typeof vm.handleAssetChange === 'function' && typeof vm.linkSelected === 'function') || {}).loadingAssets === false`, 20000)
    await nav.vm(`typeof vm.handleAssetChange === 'function' && typeof vm.linkSelected === 'function'`, `vm.tab = 2; return true`)
    const listou = await nav.esperar(`[...document.querySelectorAll('.dash-tag--project')].length > 0`, 30000)
    await sleep(1500)
    await nav.print('105-cerrado-aba-paineis-com-painel-do-projeto')
    verifica('V1', 'a aba Painéis mostra a etiqueta "Projeto" (print 105)', listou)

    // print 104: o pesquisador do Cerrado abre no ThingsBoard o painel do projeto que o do Pantanal criou
    const sessao = await io(CERRADO, 'POST', '/iot/thingsboard/session', { target: { type: 'dashboard', id: painelId } })
    if (sessao.status === 200) {
      await nav.send('Page.navigate', { url: sessao.json.url })
      const abriu = await nav.esperar(`location.pathname.includes('/dashboards/') && document.querySelectorAll('tb-widget, .tb-widget').length > 0`, 45000)
      await sleep(9000)
      const vazios = await nav.js(`[...document.querySelectorAll('tb-widget, .tb-widget')].filter(w => /No data|Sem dados/i.test(w.innerText)).length`)
      await nav.print('104-cerrado-painel-do-projeto')
      verifica('V2', 'o pesquisador do Cerrado abre no ThingsBoard o painel do projeto, com dados das duas Unidades (print 104)', abriu && vazios === 0, `${vazios} bloco(s) sem dados`)
    } else verifica('V2', 'sessão do ThingsBoard pelo Embrapa I/O', false, String(sessao.status))
  } finally { nav.fechar() }
} finally {
  const atual = await equipe()
  if (JSON.stringify(atual) !== JSON.stringify(timeOriginal)) await io(ANALISTA, 'POST', '/team', { unix: UNIX, team: timeOriginal })
  if (painelId && !process.argv.includes('--manter')) console.log('apaga o painel do teste', (await T('DELETE', `/api/dashboard/${painelId}`)).status)
}

const pasta = join(AQUI, 'resultados')
mkdirSync(pasta, { recursive: true })
writeFileSync(join(pasta, `40-painel-do-projeto-${new Date().toISOString().replace(/[:.]/g, '-')}.json`), JSON.stringify(resultados, null, 2))
const testes = resultados.filter(r => !r.info)
console.log(`\n${testes.filter(r => r.ok).length}/${testes.length} PASS`)
