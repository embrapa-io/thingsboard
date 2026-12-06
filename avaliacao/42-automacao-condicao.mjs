// Prova de conceito: automação por condição ("nível > 90 fecha a válvula"), guardada como DADO no ThingsBoard e
// executada no Edge, mesmo sem a Central. Sem tela nova no Embrapa I/O: o backend (aqui, este script com a chave de
// administrador, no papel da conta de serviço) grava as regras; o ThingsBoard guarda e executa.
//
//   onde fica a regra   atributo de servidor "automacoes" no ASSET da localidade (o Responsável não escreve no asset)
//   como é achada       relação "Automacao" localidade → dispositivo, criada pelo grupo da localidade (44); a rule chain sobe do sensor à localidade
//   quem executa        rule chain de Edge "Embrapa · Automação", chamada pela raiz do Edge a cada telemetria
//   estado              atributo de servidor "automacaoEstado" no sensor (só controla histerese e intervalo)
//
//   node 42-automacao-condicao.mjs --instalar   grupo "Localidades no Edge", relações, rule chains
//   node 42-automacao-condicao.mjs              os testes (corta a rede do Edge com a Central por ~2 min)
//   node 42-automacao-condicao.mjs --desfazer   tira tudo o que o --instalar pôs
//
// As leituras do teste vão numa chave própria (testeNivel), mandada ao Edge pelo HTTP com o token do medidor;
// o simulador nunca manda essa chave, então as leituras dele não disparam nada.
import { execFileSync } from 'node:child_process'
import { writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { T, call, list, page, must, sleep } from '../rbac/lib.mjs'

const AQUI = dirname(fileURLToPath(import.meta.url))
const PANTANAL = 'Embrapa Pantanal'
const LOCALIDADE = 'Campo experimental Fazenda Nhumirim'
const RELACAO = 'Automacao'
const CADEIA = 'Embrapa · Automação'
const NO_RAIZ = 'Automação da localidade'
const EDGE_NOME = 'Edge01'
const EDGE_CONTAINER = 'thingsboard_edge-edge-1'
const REDE_CENTRAL = 'io_thingsboard'
const EDGE_HTTP = 'http://127.0.0.1:9190'
const SENSOR = { id: 'd8aeeab0-805a-11f1-8437-03b581bdbdfe', nome: 'Medidor_Nivel_Reservatorio_Pantanal_02' }
const VALVULA = { id: 'd91af2f0-805a-11f1-8437-03b581bdbdfe', nome: 'Valvula_Agua_Remota_Pantanal_01' }
// localidade sem Edge: o PAVAP, com sensor e ar-condicionado ligados direto à Central
const PAVAP = 'Laboratório de Parasitologia Veterinária Aplicada (PAVAP)'
const CENTRAL_HTTP = 'http://127.0.0.1:9095'
const RESP = 'pesquisador.pantanal@embrapa.br'
const OUTRA = 'pesquisador.gadodecorte@embrapa.br'

const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim()
const sql = q => docker('exec', 'thingsboard_edge-db-1', 'psql', '-U', 'edge', '-d', 'edge', '-At', '-c', q)
const hora = ts => new Date(ts).toLocaleTimeString('pt-BR', { timeZone: 'America/Campo_Grande' })
const esperar = async (cond, ms, passo = 2000) => { const fim = Date.now() + ms; while (Date.now() < fim) { if (await cond()) return true; await sleep(passo) } return false }
const resumo = r => `HTTP ${r.status}${r.status === 200 ? '' : ' ' + ((r.json && r.json.message) || '').slice(0, 110)}`

const pantanal = list(await T('GET', '/api/customers' + page)).find(c => c.title === PANTANAL)
const edge = list(await T('GET', '/api/edges' + page)).find(e => e.name === EDGE_NOME)
const asset = list(await T('GET', `/api/tenant/assets?pageSize=50&page=0&textSearch=${encodeURIComponent(LOCALIDADE)}`)).find(a => a.name === LOCALIDADE)
// assets só chegam ao Edge por grupo. O "All" da Unidade é aceito pela API, mas o Edge não recebe nada (testado);
// então um grupo só por Unidade com Edge, com as localidades que ele atende
const GRUPO_EDGE = 'Localidades no Edge'
const gruposAsset = async () => list(await T('GET', `/api/entityGroups/CUSTOMER/${pantanal.id.id}/ASSET`))
const grupoAll = async () => (await gruposAsset()).find(g => g.groupAll)
const cadeia = async (tipo = 'EDGE') => list(await T('GET', `/api/ruleChains${page}&type=${tipo}`)).find(c => c.name === CADEIA)
const porNome = async nome => (await T('GET', `/api/tenant/devices?deviceName=${encodeURIComponent(nome)}`)).json
const assetPavap = list(await T('GET', `/api/tenant/assets?pageSize=50&page=0&textSearch=${encodeURIComponent('PAVAP')}`)).find(a => a.name === PAVAP)
const SENSOR_C = await porNome('Sensor_Temperatura_Umidade_PAVAP_01')
const AR = await porNome('Ar_Condicionado_PAVAP_01')
const ref = (entityType, id) => ({ entityType, id })
const NO_EDGE = 'Repassar ao Edge'
const cadeiasCore = list(await T('GET', `/api/ruleChains${page}&type=CORE`))
const raizCentral = () => cadeiasCore.find(c => c.root)

// ---------------- a rule chain de automação, igual na Central e no Edge
// Leituras de dispositivos do Edge também chegam à Central, com metadata.source = "edge". A Central pula essas
// (quem executa é o Edge); o Edge executa tudo o que recebe. Assim a regra não precisa dizer onde roda.
const SCRIPT = ondeRoda => `var regras = ${ondeRoda === 'central' ? 'metadata.source == "edge" ? [] : ' : ''}(metadata.automacoes != null && metadata.automacoes != "" ? JSON.parse(metadata.automacoes) : []);
var estado = metadata.ss_automacaoEstado != null && metadata.ss_automacaoEstado != "" ? JSON.parse(metadata.ss_automacaoEstado) : {};
var agora = metadata.ts != null ? parseLong(metadata.ts) : 0;
var saida = [];
var mudou = false;
foreach (r : regras) {
  if (r.ativa == true && r.quando != null && r.quando.tipo == "condicao" && r.quando.sensor == metadata.origemId && msg[r.quando.chave] != null) {
    var v = parseDouble("" + msg[r.quando.chave]);
    var st = estado[r.id] != null ? estado[r.id] : {"ligada": false, "ts": 0};
    var livre = agora - st.ts >= (r.intervaloMinimoSeg != null ? r.intervaloMinimoSeg : 0) * 1000;
    var op = st.ligada ? (r.desfazer != null ? r.desfazer.operador : "") : r.quando.operador;
    var lim = st.ligada ? (r.desfazer != null ? r.desfazer.valor : 0) : r.quando.valor;
    var bate = (op == ">" && v > lim) || (op == ">=" && v >= lim) || (op == "<" && v < lim) || (op == "<=" && v <= lim) || (op == "==" && v == lim);
    if (bate && livre) {
      var params = st.ligada ? r.desfazer.parametros : r.acao.parametros;
      saida.add({msg: {"method": r.acao.metodo, "params": params}, metadata: {"alvo": r.acao.nome, "regra": r.id, "oneway": "true", "localidadeSensor": metadata.localidadeSensor, "alvoId": r.acao.dispositivo}, msgType: "RPC_CALL_FROM_SERVER_TO_DEVICE"});
      estado[r.id] = {"ligada": !st.ligada, "ts": agora};
      mudou = true;
    }
  }
}
if (mudou) { saida.add({msg: {"automacaoEstado": estado}, metadata: metadata, msgType: "POST_ATTRIBUTES_REQUEST"}); }
if (saida.size() == 0) { saida.add({msg: {}, metadata: metadata, msgType: "NADA"}); }
return saida;`

const montarCadeia = ondeRoda => {
  const nodes = []
  const add = (type, name, configuration, x, y) => { nodes.push({ type: 'org.thingsboard.rule.engine.' + type, name, configuration, additionalInfo: { layoutX: x, layoutY: y }, debugMode: false }); return nodes.length - 1 }
  // ids, não nomes: renomear um dispositivo não confunde a regra
  const quem = add('metadata.TbGetOriginatorFieldsNode', 'Quem mandou', { fetchTo: 'METADATA', dataMapping: { id: 'origemId' }, ignoreNullStrings: false }, 40, 150)
  const local = add('metadata.TbGetRelatedAttributeNode', 'Regras da localidade', {
    fetchTo: 'METADATA', dataToFetch: 'ATTRIBUTES', dataMapping: { automacoes: 'automacoes' },
    relationsQuery: { direction: 'TO', maxLevel: 1, fetchLastLevelOnly: false, filters: [{ relationType: RELACAO, entityTypes: ['ASSET'], negate: false }] }
  }, 300, 150)
  // nome da localidade do sensor, para conferir depois que o atuador é da mesma
  const locSensor = add('metadata.TbGetRelatedAttributeNode', 'Localidade do sensor', {
    fetchTo: 'METADATA', dataToFetch: 'FIELDS', dataMapping: { name: 'localidadeSensor' },
    relationsQuery: { direction: 'TO', maxLevel: 1, fetchLastLevelOnly: false, filters: [{ relationType: RELACAO, entityTypes: ['ASSET'], negate: false }] }
  }, 300, 300)
  const est = add('metadata.TbGetAttributesNode', 'Estado das regras', {
    fetchTo: 'METADATA', clientAttributeNames: [], sharedAttributeNames: [], serverAttributeNames: ['automacaoEstado'], latestTsKeyNames: [], tellFailureIfAbsent: false, getLatestValueWithTs: false
  }, 560, 150)
  const avaliar = add('transform.TbTransformMsgNode', 'Avaliar condições', { scriptLang: 'TBEL', jsScript: '', tbelScript: SCRIPT(ondeRoda) }, 820, 150)
  const tipo = add('filter.TbMsgTypeSwitchNode', 'Comando ou estado', { version: 0 }, 1080, 150)
  const alvo = add('transform.TbChangeOriginatorNode', 'Ir para o atuador', {
    originatorSource: 'ENTITY', entityType: 'DEVICE', entityNamePattern: '${alvo}', preserveOriginatorIfCustomer: false,
    relationsQuery: { direction: 'FROM', maxLevel: 1, fetchLastLevelOnly: false, filters: [] }
  }, 1080, 300)
  // o atuador tem de estar na mesma localidade do sensor (sem relação com localidade nenhuma, a busca falha e para)
  const idAlvo = add('metadata.TbGetOriginatorFieldsNode', 'Id do atuador', { fetchTo: 'METADATA', dataMapping: { id: 'atuadorId' }, ignoreNullStrings: false }, 820, 450)
  const locAlvo = add('metadata.TbGetRelatedAttributeNode', 'Localidade do atuador', {
    fetchTo: 'METADATA', dataToFetch: 'FIELDS', dataMapping: { name: 'localidadeAlvo' },
    relationsQuery: { direction: 'TO', maxLevel: 1, fetchLastLevelOnly: false, filters: [{ relationType: RELACAO, entityTypes: ['ASSET'], negate: false }] }
  }, 1080, 450)
  const mesma = add('filter.TbJsFilterNode', 'Mesma localidade?', { scriptLang: 'TBEL', jsScript: '',
    // o nome só serve para achar o atuador; quem decide é o id (atuador renomeado: o nome acha outro ou nenhum, e para aqui)
    tbelScript: 'return metadata.localidadeAlvo != null && metadata.localidadeAlvo == metadata.localidadeSensor && metadata.atuadorId == metadata.alvoId;' }, 1340, 450)
  const rpc = add('rpc.TbSendRPCRequestNode', 'Mandar comando', { timeoutInSeconds: 60 }, 1340, 300)
  const salvar = add('telemetry.TbMsgAttributesNode', 'Gravar estado', {
    processingSettings: { type: 'ON_EVERY_MESSAGE' }, scope: 'SERVER_SCOPE', notifyDevice: false, sendAttributesUpdatedNotification: false, updateAttributesOnlyOnValueChange: false
  }, 1340, 150)
  const connections = [
    { fromIndex: quem, toIndex: local, type: 'Success' },
    { fromIndex: local, toIndex: locSensor, type: 'Success' },
    { fromIndex: locSensor, toIndex: est, type: 'Success' },
    { fromIndex: est, toIndex: avaliar, type: 'Success' },
    { fromIndex: avaliar, toIndex: tipo, type: 'Success' },
    { fromIndex: tipo, toIndex: alvo, type: 'RPC Request to Device' },
    { fromIndex: alvo, toIndex: idAlvo, type: 'Success' },
    { fromIndex: idAlvo, toIndex: locAlvo, type: 'Success' },
    { fromIndex: locAlvo, toIndex: mesma, type: 'Success' },
    { fromIndex: mesma, toIndex: rpc, type: 'True' },
    { fromIndex: tipo, toIndex: salvar, type: 'Post attributes' }
  ]
  return { firstNodeIndex: quem, nodes, connections }
}

async function instalar () {
  await T('DELETE', `/api/edge/${edge.id.id}/entityGroup/${(await grupoAll()).id.id}/ASSET`) // da tentativa com o All
  let g = (await gruposAsset()).find(x => x.name === GRUPO_EDGE)
  if (!g) g = must(await T('POST', '/api/entityGroup', { name: GRUPO_EDGE, type: 'ASSET', ownerId: pantanal.id }), 'grupo de asset')
  must(await T('POST', `/api/entityGroup/${g.id.id}/addEntities`, [asset.id.id]), 'localidade no grupo')
  must(await T('POST', `/api/edge/${edge.id.id}/entityGroup/${g.id.id}/ASSET`), 'grupo no Edge')
  // a relação localidade → dispositivo vem do grupo "<localidade> · Dispositivos" (44-relacao-localidade.mjs)
  // rule chain de Edge
  let c = await cadeia()
  if (!c) c = must(await T('POST', '/api/ruleChain', { name: CADEIA, type: 'EDGE', debugMode: false }), 'rule chain')
  must(await T('POST', '/api/ruleChain/metadata', { ruleChainId: c.id, ...montarCadeia('edge') }), 'nós da automação')
  must(await T('POST', `/api/edge/${edge.id.id}/ruleChain/${c.id.id}`), 'rule chain no Edge')
  // a raiz do Edge chama a automação a cada telemetria
  const m = (await T('GET', `/api/ruleChain/${edge.rootRuleChainId.id}/metadata`)).json
  if (!m.nodes.some(n => n.name === NO_RAIZ)) {
    const sw = m.nodes.findIndex(n => n.type.endsWith('TbMsgTypeSwitchNode'))
    m.nodes.push({ type: 'org.thingsboard.rule.engine.flow.TbRuleChainInputNode', name: NO_RAIZ, configuration: { ruleChainId: c.id.id, forwardMsgToDefaultRuleChain: false }, additionalInfo: { layoutX: 900, layoutY: 600 }, debugMode: false })
    m.connections.push({ fromIndex: sw, toIndex: m.nodes.length - 1, type: 'Post telemetry' })
    must(await T('POST', '/api/ruleChain/metadata', m), 'raiz do Edge')
  }
  // a mesma cadeia na Central, para as localidades sem Edge, chamada pela raiz da Central
  let cc = await cadeia('CORE')
  if (!cc) cc = must(await T('POST', '/api/ruleChain', { name: CADEIA, type: 'CORE', debugMode: false }), 'rule chain da Central')
  must(await T('POST', '/api/ruleChain/metadata', { ruleChainId: cc.id, ...montarCadeia('central') }), 'nós da automação na Central')
  const rc = (await T('GET', `/api/ruleChain/${raizCentral().id.id}/metadata`)).json
  if (!rc.nodes.some(n => n.name === NO_RAIZ)) {
    const sw = rc.nodes.findIndex(n => n.type.endsWith('TbMsgTypeSwitchNode'))
    rc.nodes.push({ type: 'org.thingsboard.rule.engine.flow.TbRuleChainInputNode', name: NO_RAIZ, configuration: { ruleChainId: cc.id.id, forwardMsgToDefaultRuleChain: false }, additionalInfo: { layoutX: 900, layoutY: 750 }, debugMode: false })
    rc.connections.push({ fromIndex: sw, toIndex: rc.nodes.length - 1, type: 'Post telemetry' })
    must(await T('POST', '/api/ruleChain/metadata', rc), 'raiz da Central (automação)')
  }
  // a Central só repassa ao Edge atributos alterados depois da atribuição se a raiz dela tiver o nó "Push to edge"
  // (vem na raiz padrão do ThingsBoard; esta instalação não tinha)
  const r = (await T('GET', `/api/ruleChain/${raizCentral().id.id}/metadata`)).json
  if (!r.nodes.some(n => n.name === NO_EDGE)) {
    const sw = r.nodes.findIndex(n => n.type.endsWith('TbMsgTypeSwitchNode'))
    r.nodes.push({ type: 'org.thingsboard.rule.engine.edge.TbMsgPushToEdgeNode', name: NO_EDGE, configuration: { scope: 'SERVER_SCOPE' }, additionalInfo: { layoutX: 900, layoutY: 600 }, debugMode: false })
    for (const tipo of ['Attributes Updated', 'Attributes Deleted']) r.connections.push({ fromIndex: sw, toIndex: r.nodes.length - 1, type: tipo })
    must(await T('POST', '/api/ruleChain/metadata', r), 'raiz da Central')
  }
  console.log('instalado')
}

const tirarNo = async (cadeiaId, nome) => {
  const m = (await T('GET', `/api/ruleChain/${cadeiaId}/metadata`)).json
  const i = m.nodes.findIndex(n => n.name === nome)
  if (i < 0) return
  m.nodes.splice(i, 1)
  m.connections = m.connections.filter(c => c.toIndex !== i && c.fromIndex !== i).map(c => ({ ...c, fromIndex: c.fromIndex > i ? c.fromIndex - 1 : c.fromIndex, toIndex: c.toIndex > i ? c.toIndex - 1 : c.toIndex }))
  console.log(nome, (await T('POST', '/api/ruleChain/metadata', m)).status)
}
async function desfazer () {
  await tirarNo(edge.rootRuleChainId.id, NO_RAIZ)
  await tirarNo(raizCentral().id.id, NO_EDGE)
  await tirarNo(raizCentral().id.id, NO_RAIZ)
  const cc = await cadeia('CORE')
  if (cc) console.log('rule chain da Central', (await T('DELETE', `/api/ruleChain/${cc.id.id}`)).status)
  await T('DELETE', `/api/plugins/telemetry/ASSET/${assetPavap.id.id}/SERVER_SCOPE?keys=automacoes`)
  await T('DELETE', `/api/plugins/telemetry/DEVICE/${SENSOR_C.id.id}/SERVER_SCOPE?keys=automacaoEstado`)
  const c = await cadeia()
  if (c) { await T('DELETE', `/api/edge/${edge.id.id}/ruleChain/${c.id.id}`); console.log('rule chain', (await T('DELETE', `/api/ruleChain/${c.id.id}`)).status) }
  await T('DELETE', `/api/plugins/telemetry/ASSET/${asset.id.id}/SERVER_SCOPE?keys=automacoes`)
  await T('DELETE', `/api/plugins/telemetry/DEVICE/${SENSOR.id}/SERVER_SCOPE?keys=automacaoEstado,automacoes`)
  const g = (await gruposAsset()).find(x => x.name === GRUPO_EDGE)
  if (g) { await T('DELETE', `/api/edge/${edge.id.id}/entityGroup/${g.id.id}/ASSET`); console.log('grupo de asset', (await T('DELETE', `/api/entityGroup/${g.id.id}`)).status) }
}

if (process.argv.includes('--instalar')) { await instalar(); process.exit(0) }
if (process.argv.includes('--desfazer')) { await desfazer(); process.exit(0) }

// ---------------- testes
const resultados = []
const verifica = (id, texto, ok, detalhe = '') => { resultados.push({ id, texto, ok, detalhe }); console.log(`${ok ? 'PASS' : 'FALHA'} ${id} — ${texto}${detalhe ? ' | ' + detalhe : ''}`) }
const info = (id, texto, detalhe) => { resultados.push({ id, texto, info: true, detalhe }); console.log(`INFO ${id} — ${texto} | ${detalhe}`) }
const sessao = async email => {
  const u = list(await T('GET', `/api/user/users?pageSize=10&page=0&textSearch=${encodeURIComponent(email)}`)).find(x => x.email === email)
  const token = (await T('GET', `/api/user/${u.id.id}/token`)).json.token
  return (method, path, body) => call(method, path, 'Bearer ' + token, body)
}
const tokenSensor = (await T('GET', `/api/device/${SENSOR.id}/credentials`)).json.credentialsId
const ler = async valores => fetch(`${EDGE_HTTP}/api/v1/${tokenSensor}/telemetry`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(valores), signal: AbortSignal.timeout(8000) }).then(r => r.status).catch(e => 'erro ' + e.message)
const valvulaNoEdge = desde => sql(`select t.ts, t.bool_v from ts_kv t join key_dictionary k on k.key_id = t.key where t.entity_id = '${VALVULA.id}' and k.key = 'valveOpen' and t.ts > ${desde} order by t.ts`)
  .split('\n').filter(Boolean).map(l => { const [ts, b] = l.split('|'); return { ts: Number(ts), aberta: b === 't' } })
const valvulaNaCentral = async () => { const r = (((await T('GET', `/api/plugins/telemetry/DEVICE/${VALVULA.id}/values/timeseries?keys=valveOpen`)).json || {}).valveOpen || [])[0]; return r ? String(r.value) === 'true' : null }
const historicoCentral = async (a, b) => (((await T('GET', `/api/plugins/telemetry/DEVICE/${VALVULA.id}/values/timeseries?keys=valveOpen&startTs=${a}&endTs=${b}&limit=1000`)).json || {}).valveOpen || []).map(p => ({ ts: p.ts, aberta: String(p.value) === 'true' }))
const edgeAtivo = async () => (((await T('GET', `/api/plugins/telemetry/EDGE/${edge.id.id}/values/attributes/SERVER_SCOPE?keys=active`)).json || []).find(x => x.key === 'active') || {}).value
// espera a válvula chegar a um estado no banco do Edge, depois de um instante
const vira = async (aberta, desde, ms = 30000) => { let achou = null; await esperar(async () => { achou = valvulaNoEdge(desde).find(p => p.aberta === aberta); return !!achou }, ms); return achou }

// a regra, como o backend gravaria: nível de teste > 90 fecha a válvula; < 70 abre de novo
const REGRA = {
  id: 'teste42', nome: 'Fechar a válvula com o reservatório cheio', ativa: true,
  quando: { tipo: 'condicao', sensor: SENSOR.id, chave: 'testeNivel', operador: '>', valor: 90 },
  acao: { dispositivo: VALVULA.id, nome: VALVULA.nome, metodo: 'setValve', parametros: { open: false } },
  desfazer: { operador: '<', valor: 70, parametros: { open: true } },
  intervaloMinimoSeg: 0,
  criadoPor: RESP, projeto: 'pecuaria-corte'
}
const tokenSensorC = (await T('GET', `/api/device/${SENSOR_C.id.id}/credentials`)).json.credentialsId
const lerCentral = async valores => fetch(`${CENTRAL_HTTP}/api/v1/${tokenSensorC}/telemetry`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(valores) }).then(r => r.status)
const arLigado = async desde => { const r = (((await T('GET', `/api/plugins/telemetry/DEVICE/${AR.id.id}/values/timeseries?keys=power`)).json || {}).power || [])[0]; return r && r.ts > desde ? String(r.value) === 'true' : null }
const valvulaDesde = async desde => { const r = (((await T('GET', `/api/plugins/telemetry/DEVICE/${VALVULA.id}/values/timeseries?keys=valveOpen`)).json || {}).valveOpen || [])[0]; return r && r.ts > desde ? String(r.value) === 'true' : null }
const REGRAS_PAVAP = [
  { id: 'teste42-ar', nome: 'Ligar o ar acima de 30 °C', ativa: true,
    quando: { tipo: 'condicao', sensor: SENSOR_C.id.id, chave: 'testeTemp', operador: '>', valor: 30 },
    acao: { dispositivo: AR.id.id, nome: AR.name, metodo: 'setPower', parametros: { on: true } },
    desfazer: { operador: '<', valor: 27, parametros: { on: false } }, intervaloMinimoSeg: 0 },
  // alvo de outra localidade (e de outra Unidade): o backend nunca gravaria isto; aqui simula um erro dele
  { id: 'teste42-intrusa', nome: 'Alvo fora da localidade', ativa: true,
    quando: { tipo: 'condicao', sensor: SENSOR_C.id.id, chave: 'testeAlvo', operador: '>', valor: 0 },
    acao: { dispositivo: VALVULA.id, nome: VALVULA.nome, metodo: 'setValve', parametros: { open: false } }, intervaloMinimoSeg: 0 }
]
const arInicial = await arLigado(0)
const inicial = await valvulaNaCentral()
let desconectado = false
try {
  if (!(await cadeia())) throw new Error('rode antes com --instalar')
  await T('DELETE', `/api/plugins/telemetry/DEVICE/${SENSOR.id}/SERVER_SCOPE?keys=automacaoEstado`)
  // começa com a válvula aberta, para a regra ter o que fechar
  if (inicial !== true) await T('POST', `/api/plugins/rpc/twoway/${VALVULA.id}`, { method: 'setValve', params: { open: true }, timeout: 10000 })

  // --- onde a regra fica e quem pode escrever
  const resp = await sessao(RESP)
  const outra = await sessao(OUTRA)
  const s1 = await resp('POST', `/api/plugins/telemetry/ASSET/${asset.id.id}/attributes/SERVER_SCOPE`, { automacoes: [REGRA] })
  verifica('S1', 'o Responsável não grava regras direto no asset da localidade', s1.status === 403, resumo(s1))
  const s2 = await outra('POST', `/api/plugins/telemetry/ASSET/${asset.id.id}/attributes/SERVER_SCOPE`, { automacoes: [REGRA] })
  verifica('S2', 'Responsável de outra Unidade também não', s2.status === 403, resumo(s2))
  const w = await T('POST', `/api/plugins/telemetry/ASSET/${asset.id.id}/attributes/SERVER_SCOPE`, { automacoes: [REGRA] })
  verifica('R1', 'a conta de serviço (aqui, o administrador) grava a regra no asset', w.status === 200, resumo(w))
  const naEdge = await esperar(async () => sql(`select count(*) from attribute_kv a join key_dictionary k on k.key_id = a.attribute_key where a.entity_id = '${asset.id.id}' and k.key = 'automacoes' and a.json_v::text like '%teste42%';`) === '1', 60000)
  verifica('R2', 'a regra chega ao banco do Edge (atributo do asset)', naEdge)
  const rel = sql(`select count(*) from relation where from_id = '${asset.id.id}' and relation_type = '${RELACAO}';`)
  verifica('R3', 'as relações localidade → dispositivo chegam ao Edge', rel === '2', `${rel} de 2`)

  // --- online
  let t = Date.now()
  info('C0', 'leitura de teste 95 mandada ao Edge', String(await ler({ testeNivel: 95 })))
  let p = await vira(false, t)
  verifica('C1', 'nível 95 (> 90): o Edge fecha a válvula', !!p, p ? `${Math.round((p.ts - t) / 1000)} s` : 'não fechou em 30 s')
  t = Date.now()
  await ler({ testeNivel: 80 })
  p = await vira(true, t, 15000)
  verifica('C2', 'nível 80 (entre 70 e 90): nada muda (histerese)', !p, p ? 'abriu' : 'continuou fechada')
  await ler({ testeNivel: 65 })
  p = await vira(true, t)
  verifica('C3', 'nível 65 (< 70): o Edge abre a válvula de novo', !!p, p ? `${Math.round((p.ts - t) / 1000)} s` : 'não abriu em 30 s')

  // a cópia da regra no sensor não vale: só a do asset
  const s3 = await resp('POST', `/api/plugins/telemetry/DEVICE/${SENSOR.id}/attributes/SERVER_SCOPE`, { automacoes: [{ ...REGRA, id: 'falsa', quando: { ...REGRA.quando, chave: 'testeFalso' } }] })
  info('S3a', 'o Responsável grava uma regra no atributo do próprio sensor (ele tem escrita de atributos no dispositivo)', resumo(s3))
  await sleep(5000)
  t = Date.now()
  await ler({ testeFalso: 99 })
  p = await vira(false, t, 15000)
  verifica('S3', 'essa regra no sensor é ignorada: só vale a do asset da localidade', !p, p ? 'a válvula fechou' : 'nada mudou')

  // --- localidade sem Edge: a mesma regra roda na Central
  await T('DELETE', `/api/plugins/telemetry/DEVICE/${SENSOR_C.id.id}/SERVER_SCOPE?keys=automacaoEstado`)
  if (arInicial !== false) await T('POST', `/api/plugins/rpc/twoway/${AR.id.id}`, { method: 'setPower', params: { on: false }, timeout: 10000 })
  must(await T('POST', `/api/plugins/telemetry/ASSET/${assetPavap.id.id}/attributes/SERVER_SCOPE`, { automacoes: REGRAS_PAVAP }), 'regras do PAVAP')
  await sleep(2000)
  t = Date.now()
  info('K0', 'leitura de teste 33 °C mandada à Central', String(await lerCentral({ testeTemp: 33 })))
  let liga = null
  await esperar(async () => (liga = await arLigado(t)) === true, 30000)
  verifica('K1', 'sem Edge: 33 °C (> 30) liga o ar-condicionado do PAVAP pela Central', liga === true, `power ${liga}`)
  t = Date.now()
  await lerCentral({ testeTemp: 25 })
  await esperar(async () => (liga = await arLigado(t)) === false, 30000)
  verifica('K2', 'sem Edge: 25 °C (< 27) desliga o ar', liga === false, `power ${liga}`)
  t = Date.now()
  await lerCentral({ testeAlvo: 1 })
  let intrusa = null
  await esperar(async () => (intrusa = await valvulaDesde(t)) === false, 20000)
  verifica('K3', 'regra do PAVAP apontando para a válvula do Pantanal é barrada (atuador de outra localidade)', intrusa !== false, intrusa === false ? 'a válvula fechou' : 'a válvula não mudou')
  // a regra do Nhumirim é do Edge: a leitura dele também chega à Central, mas a Central não a executa
  const dupla = ((await T('GET', `/api/plugins/telemetry/DEVICE/${SENSOR.id}/values/attributes/SERVER_SCOPE?keys=automacaoEstado`)).json || [])[0]
  verifica('K4', 'a Central pula as leituras que vêm do Edge (source = edge): sem disparo duplo', !dupla, dupla ? 'a Central gravou estado: ' + JSON.stringify(dupla.value) : 'nenhum estado gravado pela Central')

  // --- sem a Central
  docker('network', 'disconnect', REDE_CENTRAL, EDGE_CONTAINER)
  desconectado = true
  const t0 = Date.now()
  await esperar(async () => (await edgeAtivo()) === false, 90000, 5000)
  t = Date.now()
  await ler({ testeNivel: 97 })
  const fechou = await vira(false, t)
  verifica('E1', 'sem a Central, nível 97 fecha a válvula (regra executada no Edge)', !!fechou, fechou ? `${Math.round((fechou.ts - t) / 1000)} s` : 'não fechou em 30 s')
  t = Date.now()
  await ler({ testeNivel: 60 })
  const abriu = await vira(true, t)
  verifica('E2', 'sem a Central, nível 60 abre a válvula de novo', !!abriu, abriu ? `${Math.round((abriu.ts - t) / 1000)} s` : 'não abriu em 30 s')
  const t1 = Date.now()
  docker('network', 'connect', '--alias', 'edge', REDE_CENTRAL, EDGE_CONTAINER)
  desconectado = false
  const tv = Date.now()
  await esperar(async () => (await edgeAtivo()) === true, 180000, 5000)
  const chegou = fechou && abriu && await esperar(async () => { const h = await historicoCentral(t0, t1); return h.some(x => x.ts === fechou.ts) && h.some(x => x.ts === abriu.ts) }, 300000, 5000)
  verifica('E3', 'com a volta, a Central recebe as duas mudanças com a hora original', !!chegou, `${Math.round((Date.now() - tv) / 1000)} s depois de reconectar`)
  const estado = ((await T('GET', `/api/plugins/telemetry/DEVICE/${SENSOR.id}/values/attributes/SERVER_SCOPE?keys=automacaoEstado`)).json || [])[0]
  info('E4', 'estado da regra na Central depois da volta', estado ? JSON.stringify(estado.value) : 'não sincronizou')
} finally {
  if (desconectado) { try { docker('network', 'connect', '--alias', 'edge', REDE_CENTRAL, EDGE_CONTAINER) } catch (err) { console.log('aviso: reconectar o Edge:', err.message) } }
  await T('DELETE', `/api/plugins/telemetry/ASSET/${asset.id.id}/SERVER_SCOPE?keys=automacoes`)
  await T('DELETE', `/api/plugins/telemetry/DEVICE/${SENSOR.id}/SERVER_SCOPE?keys=automacaoEstado,automacoes`)
  await T('DELETE', `/api/plugins/telemetry/ASSET/${assetPavap.id.id}/SERVER_SCOPE?keys=automacoes`)
  await T('DELETE', `/api/plugins/telemetry/DEVICE/${SENSOR_C.id.id}/SERVER_SCOPE?keys=automacaoEstado`)
  if (arInicial !== null && (await arLigado(0)) !== arInicial) console.log('ar de volta:', (await T('POST', `/api/plugins/rpc/twoway/${AR.id.id}`, { method: 'setPower', params: { on: arInicial }, timeout: 10000 })).status)
  if (inicial !== null && (await valvulaNaCentral()) !== inicial) console.log('válvula de volta:', (await T('POST', `/api/plugins/rpc/twoway/${VALVULA.id}`, { method: 'setValve', params: { open: inicial }, timeout: 10000 })).status)
}

const pasta = join(AQUI, 'resultados')
mkdirSync(pasta, { recursive: true })
writeFileSync(join(pasta, `42-automacao-condicao-${new Date().toISOString().replace(/[:.]/g, '-')}.json`), JSON.stringify(resultados, null, 2))
const testes = resultados.filter(r => !r.info)
console.log(`\n${testes.filter(r => r.ok).length}/${testes.length} PASS`)
