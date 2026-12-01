// Prova de conceito: validar no ThingsBoard os comandos aos atuadores pelos tipos fixos (maquete v102).
// Uma rule chain genérica lê os atributos de servidor `tipoAtuador` e `limites` do dispositivo, confere o
// comando (RPC Request to Device) e só então o entrega. O que é recusado não chega ao dispositivo e fica no
// atributo de servidor `ultimoComandoRecusado`, com o motivo.
//
// Tudo é isolado: perfil, rule chain e dispositivo com "(PoC)" no nome; a Root Rule Chain e os dispositivos
// do case não mudam. O "firmware" é um cliente MQTT neste processo, que responde {ok, state} e anota o que
// recebe. Os comandos saem pelo mesmo endpoint REST que os botões e knobs dos painéis do ThingsBoard usam
// (/api/plugins/rpc/...), então valem para painéis, MCP e chave de aplicação.
//
//   node 37-validacao-atuador.mjs            roda e apaga o que criou
//   node 37-validacao-atuador.mjs --manter   roda e deixa perfil, rule chain e dispositivo na Central
//   node 37-validacao-atuador.mjs --limpar   só apaga
import { writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import mqtt from 'mqtt'
import { T, must, list, page, sleep } from '../rbac/lib.mjs'

const AQUI = dirname(fileURLToPath(import.meta.url))
const NOME = 'Atuador (PoC)'
const DEV = 'Climatizador de teste (PoC)'
const MQTT_URL = process.env.TB_MQTT_URL || 'mqtt://127.0.0.1:1884'
const LIMPAR = process.argv.includes('--limpar')
const MANTER = process.argv.includes('--manter')

const resultados = []
const verifica = (id, texto, ok, detalhe = '') => {
  resultados.push({ id, texto, ok, detalhe })
  console.log(`${ok ? 'PASS' : 'FALHA'} ${id} — ${texto}${detalhe ? ' | ' + detalhe : ''}`)
}
const info = (id, texto, detalhe) => { resultados.push({ id, texto, info: true, detalhe }); console.log(`INFO ${id} — ${texto} | ${detalhe}`) }

// ---------------------------------------------------------------------------------------------------
// Script TBEL da validação: um só para os seis tipos. Deixa o motivo em metadata.recusa ('ok' = liberado).
const VALIDAR = `
var tipo = metadata.ss_tipoAtuador;
var lim = {};
if (metadata.ss_limites != null && metadata.ss_limites != '') {
  lim = JSON.parse(metadata.ss_limites);
}
var m = msg.method;
var p = msg.params;
if (p == null) {
  p = {};
}
// o ThingsBoard entrega params como texto JSON ("{\\"value\\":25}"); só objeto entra na validação
if (JSON.stringify(p).startsWith('"')) {
  if (p.startsWith('{')) {
    p = JSON.parse(p);
  } else {
    p = {};
  }
}
var r = '';
if (tipo == null || tipo == '') {
  r = 'dispositivo sem tipo de atuador: só leitura';
} else if (m == 'getState') {
  r = '';
} else if (tipo == 'liga-desliga' || tipo == 'valvula') {
  var met = 'setPower';
  var chave = 'on';
  if (tipo == 'valvula') {
    met = 'setValve';
    chave = 'open';
  }
  if (m != met) {
    r = 'o comando ' + m + ' não existe no tipo ' + tipo;
  } else if (!(p[chave] == true || p[chave] == false)) {
    r = chave + ' precisa ser verdadeiro ou falso';
  } else if (p.minutes != null) {
    if (lim.maxMin == null || lim.maxMin == '') {
      r = 'este aparelho não tem tempo máximo: ligar por um tempo não está liberado';
    } else if (p.minutes < 1 || p.minutes > lim.maxMin) {
      r = 'minutes fora do limite (1 a ' + lim.maxMin + ')';
    }
  }
} else if (tipo == 'valor-alvo') {
  if (m == 'setPower') {
    if (!(p.on == true || p.on == false)) {
      r = 'on precisa ser verdadeiro ou falso';
    }
  } else if (m == 'setTarget') {
    if (p.value == null) {
      r = 'falta o parâmetro value';
    } else if (p.value < lim.min || p.value > lim.max) {
      r = 'value fora do limite (' + lim.min + ' a ' + lim.max + ')';
    }
  } else {
    r = 'o comando ' + m + ' não existe no tipo valor-alvo';
  }
} else if (tipo == 'intensidade') {
  if (m != 'setLevel') {
    r = 'o comando ' + m + ' não existe no tipo intensidade';
  } else if (p.percent == null || p.percent < lim.min || p.percent > lim.max) {
    r = 'percent fora do limite (' + lim.min + ' a ' + lim.max + ')';
  }
} else if (tipo == 'abertura') {
  if (m == 'setPosition') {
    if (p.percent == null || p.percent < 0 || p.percent > 100) {
      r = 'percent fora do limite (0 a 100)';
    }
  } else if (m != 'stop') {
    r = 'o comando ' + m + ' não existe no tipo abertura';
  }
} else if (tipo == 'dosagem') {
  if (m != 'dose') {
    r = 'o comando ' + m + ' não existe no tipo dosagem';
  } else if (p.amount == null || p.amount <= 0 || p.amount > lim.max) {
    r = 'amount fora do limite (até ' + lim.max + ')';
  }
} else {
  r = 'tipo de atuador desconhecido: ' + tipo;
}
// metadado vazio não se mantém entre nós: "ok" marca o comando liberado
if (r == '') {
  r = 'ok';
}
metadata.recusa = r;
return {msg: msg, metadata: metadata, msgType: msgType};
`
// registro da recusa, para quem precisar saber por que o comando não saiu
const REGISTRAR = `
var rec = {ultimoComandoRecusado: {method: msg.method, params: msg.params, motivo: metadata.recusa}};
return {msg: rec, metadata: metadata, msgType: 'POST_ATTRIBUTES_REQUEST'};
`

// ---------------------------------------------------------------------------------------------------
async function limpar () {
  const devs = list(await T('GET', '/api/tenant/devices' + page + '&textSearch=' + encodeURIComponent('(PoC)')))
  for (const d of devs.filter(d => d.name === DEV)) console.log('apaga dispositivo', (await T('DELETE', '/api/device/' + d.id.id)).status)
  for (const p of list(await T('GET', '/api/deviceProfiles' + page)).filter(p => p.name === NOME)) console.log('apaga perfil', (await T('DELETE', '/api/deviceProfile/' + p.id.id)).status)
  for (const c of list(await T('GET', '/api/ruleChains' + page)).filter(c => c.name === NOME)) console.log('apaga rule chain', (await T('DELETE', '/api/ruleChain/' + c.id.id)).status)
}

async function testarScript (casos) {
  // o próprio ThingsBoard executa o TBEL (endpoint do botão "Test" do editor de regras)
  const out = []
  for (const c of casos) {
    const r = await T('POST', '/api/ruleChain/testScript?scriptType=update&scriptLang=TBEL', {
      script: VALIDAR, scriptType: 'update', argNames: ['msg', 'metadata', 'msgType'],
      // params como texto JSON, igual à mensagem real "RPC Request to Device"
      msg: JSON.stringify({ method: c.method, params: JSON.stringify(c.params), additionalInfo: null }), metadata: c.metadata, msgType: 'RPC_CALL_FROM_SERVER_TO_DEVICE'
    })
    let recusa = null, erro = r.json && r.json.error
    try { recusa = JSON.parse(r.json.output).metadata.recusa } catch { }
    out.push({ ...c, status: r.status, recusa, erro })
  }
  return out
}

async function criarRegra () {
  const root = list(await T('GET', '/api/ruleChains' + page)).find(c => c.root)
  const rootMd = must(await T('GET', '/api/ruleChain/' + root.id.id + '/metadata'), 'metadata da root')
  const tipo = sufixo => rootMd.nodes.find(n => n.type.endsWith(sufixo)).type
  const cfg = sufixo => structuredClone(rootMd.nodes.find(n => n.type.endsWith(sufixo)).configuration)
  const chain = must(await T('POST', '/api/ruleChain', { name: NOME, type: 'CORE', debugMode: false }), 'rule chain')
  const salvarAttrServidor = cfg('TbMsgAttributesNode'); salvarAttrServidor.scope = 'SERVER_SCOPE'
  const nodes = [
    /* 0 */ { type: tipo('TbMsgTypeSwitchNode'), name: 'Tipo da mensagem', configuration: cfg('TbMsgTypeSwitchNode') },
    /* 1 */ { type: tipo('TbMsgTimeseriesNode'), name: 'Salvar telemetria', configuration: cfg('TbMsgTimeseriesNode') },
    /* 2 */ { type: tipo('TbMsgAttributesNode'), name: 'Salvar atributos do cliente', configuration: cfg('TbMsgAttributesNode') },
    /* 3 */ { type: 'org.thingsboard.rule.engine.metadata.TbGetAttributesNode', name: 'Tipo e limites do atuador',
      configuration: { tellFailureIfAbsent: false, fetchTo: 'METADATA', clientAttributeNames: [], sharedAttributeNames: [],
        serverAttributeNames: ['tipoAtuador', 'limites'], latestTsKeyNames: [], getLatestValueWithTs: false } },
    /* 4 */ { type: 'org.thingsboard.rule.engine.transform.TbTransformMsgNode', name: 'Validar comando',
      configuration: { scriptLang: 'TBEL', tbelScript: VALIDAR, jsScript: 'return {msg: msg, metadata: metadata, msgType: msgType};' } },
    /* 5 */ { type: 'org.thingsboard.rule.engine.filter.TbJsFilterNode', name: 'Comando liberado?',
      configuration: { scriptLang: 'TBEL', tbelScript: "return metadata.recusa == 'ok';", jsScript: "return metadata.recusa === 'ok';" } },
    /* 6 */ { type: tipo('TbSendRPCRequestNode'), name: 'Enviar ao dispositivo', configuration: cfg('TbSendRPCRequestNode') },
    /* 7 */ { type: 'org.thingsboard.rule.engine.transform.TbTransformMsgNode', name: 'Registrar recusa',
      configuration: { scriptLang: 'TBEL', tbelScript: REGISTRAR, jsScript: 'return {msg: msg, metadata: metadata, msgType: msgType};' } },
    /* 8 */ { type: tipo('TbMsgAttributesNode'), name: 'Salvar recusa (atributo de servidor)', configuration: salvarAttrServidor }
  ].map((n, i) => ({ ...n, debugMode: process.argv.includes('--debug'), additionalInfo: { layoutX: 300 + 220 * (i % 4), layoutY: 150 + 120 * Math.floor(i / 4) } }))
  const connections = [
    { fromIndex: 0, toIndex: 1, type: 'Post telemetry' },
    { fromIndex: 0, toIndex: 2, type: 'Post attributes' },
    { fromIndex: 0, toIndex: 3, type: 'RPC Request to Device' },
    { fromIndex: 3, toIndex: 4, type: 'Success' },
    { fromIndex: 4, toIndex: 5, type: 'Success' },
    { fromIndex: 5, toIndex: 6, type: 'True' },
    { fromIndex: 5, toIndex: 7, type: 'False' },
    { fromIndex: 7, toIndex: 8, type: 'Success' }
  ]
  must(await T('POST', '/api/ruleChain/metadata', { ruleChainId: chain.id, firstNodeIndex: 0, nodes, connections }), 'metadata da PoC')
  return chain
}

async function criarPerfil (chain) {
  const base = list(await T('GET', '/api/deviceProfiles' + page)).find(p => p.name === 'default')
  const full = must(await T('GET', '/api/deviceProfile/' + base.id.id), 'perfil default')
  const novo = { ...full, name: NOME, default: false, description: 'Prova de conceito: validação de comandos por tipo de atuador', defaultRuleChainId: chain.id }
  delete novo.id; delete novo.createdTime; delete novo.version; delete novo.externalId
  return must(await T('POST', '/api/deviceProfile', novo), 'perfil')
}

async function rpc (id, tipo, corpo, base = '/api/plugins/rpc') {
  const t0 = Date.now()
  const r = await T('POST', `${base}/${tipo}/${id}`, corpo)
  return { status: r.status, ms: Date.now() - t0, json: r.json, text: r.text.slice(0, 200) }
}
const recusa = async id => {
  const r = await T('GET', `/api/plugins/telemetry/DEVICE/${id}/values/attributes/SERVER_SCOPE?keys=ultimoComandoRecusado`)
  const a = (r.json || [])[0]
  return a ? (typeof a.value === 'string' ? JSON.parse(a.value) : a.value) : null
}
const setAttrs = (id, attrs) => T('POST', `/api/plugins/telemetry/DEVICE/${id}/attributes/SERVER_SCOPE`, attrs)

// ---------------------------------------------------------------------------------------------------
await limpar()
if (LIMPAR) process.exit(0)

// S: o script decide certo, executado pelo próprio ThingsBoard
const LIM = JSON.stringify({ qty: 'temperatura', min: 17, max: 30 })
const casos = await testarScript([
  { id: 'S1', texto: 'valor-alvo, setTarget 25 (dentro de 17–30) passa', method: 'setTarget', params: { value: 25 }, metadata: { ss_tipoAtuador: 'valor-alvo', ss_limites: LIM }, espera: '' },
  { id: 'S2', texto: 'valor-alvo, setTarget 35 (acima) é recusado', method: 'setTarget', params: { value: 35 }, metadata: { ss_tipoAtuador: 'valor-alvo', ss_limites: LIM }, espera: 'fora' },
  { id: 'S3', texto: 'valor-alvo, comando que o tipo não tem (setMode) é recusado', method: 'setMode', params: { mode: 'cool' }, metadata: { ss_tipoAtuador: 'valor-alvo', ss_limites: LIM }, espera: 'não existe' },
  { id: 'S4', texto: 'sem tipoAtuador, até getState é recusado (só leitura)', method: 'getState', params: {}, metadata: {}, espera: 'só leitura' },
  { id: 'S5', texto: 'válvula, abrir por 20 min com máximo de 30 passa', method: 'setValve', params: { open: true, minutes: 20 }, metadata: { ss_tipoAtuador: 'valvula', ss_limites: '{"maxMin":30}' }, espera: '' },
  { id: 'S6', texto: 'válvula, abrir por 90 min com máximo de 30 é recusado', method: 'setValve', params: { open: true, minutes: 90 }, metadata: { ss_tipoAtuador: 'valvula', ss_limites: '{"maxMin":30}' }, espera: 'fora' },
  { id: 'S7', texto: 'intensidade, setLevel 120 é recusado', method: 'setLevel', params: { percent: 120 }, metadata: { ss_tipoAtuador: 'intensidade', ss_limites: '{"min":0,"max":100}' }, espera: 'fora' },
  { id: 'S8', texto: 'dosagem, dose de 800 mL com máximo de 500 é recusada', method: 'dose', params: { amount: 800 }, metadata: { ss_tipoAtuador: 'dosagem', ss_limites: '{"unit":"mL","max":500,"gap":5}' }, espera: 'fora' },
  { id: 'S9', texto: 'abertura, stop passa', method: 'stop', params: {}, metadata: { ss_tipoAtuador: 'abertura' }, espera: '' }
])
for (const c of casos) {
  const ok = c.status === 200 && !c.erro && (c.espera === '' ? c.recusa === 'ok' : (c.recusa || '').includes(c.espera))
  verifica(c.id, 'script TBEL: ' + c.texto, ok, c.erro ? 'erro: ' + c.erro : 'recusa = "' + c.recusa + '"')
}

const chain = await criarRegra()
const perfil = await criarPerfil(chain)
const dev = must(await T('POST', '/api/device', { name: DEV, label: 'Climatizador de teste (PoC)', deviceProfileId: perfil.id }), 'dispositivo')
const ID = dev.id.id
const token = must(await T('GET', `/api/device/${ID}/credentials`), 'credenciais').credentialsId
must(await setAttrs(ID, { tipoAtuador: 'valor-alvo', limites: { qty: 'temperatura', min: 17, max: 30 } }), 'atributos')
verifica('C1', 'perfil, rule chain e dispositivo de teste criados (a Root Rule Chain não muda)', true, `dispositivo ${ID.slice(0, 8)}…`)

// "firmware": responde a todo comando que chegar e anota o que recebeu
const recebidos = []
const estado = { on: false, target: 22 }
const cli = mqtt.connect(MQTT_URL, { username: token, clientId: 'poc-atuador-' + Date.now() })
await new Promise((ok, falha) => { cli.once('connect', ok); cli.once('error', falha); setTimeout(() => falha(new Error('MQTT sem conexão')), 10000) })
cli.subscribe('v1/devices/me/rpc/request/+')
cli.on('message', (topico, corpo) => {
  const req = JSON.parse(corpo.toString()); const reqId = topico.split('/').pop()
  recebidos.push(req)
  if (req.method === 'setPower') estado.on = req.params.on
  if (req.method === 'setTarget') estado.target = req.params.value
  cli.publish('v1/devices/me/rpc/response/' + reqId, JSON.stringify({ ok: true, state: estado }))
})
await sleep(1500)
verifica('F1', 'firmware simulado conectado por MQTT, inscrito em v1/devices/me/rpc/request/+', cli.connected)

const TIMEOUT = 4000
try {
  // R1 dentro do limite
  let n = recebidos.length
  let r = await rpc(ID, 'twoway', { method: 'setTarget', params: { value: 25 }, timeout: TIMEOUT })
  verifica('R1', 'setTarget 25 passa pela rule chain, chega ao dispositivo e a resposta volta', r.status === 200 && recebidos.length === n + 1 && r.json && r.json.ok === true,
    `HTTP ${r.status} em ${r.ms} ms · resposta ${JSON.stringify(r.json)}`)

  // R2 fora do limite
  n = recebidos.length
  r = await rpc(ID, 'twoway', { method: 'setTarget', params: { value: 35 }, timeout: TIMEOUT })
  await sleep(800)
  let rec = await recusa(ID)
  verifica('R2', 'setTarget 35 é barrado: não chega ao dispositivo', recebidos.length === n, `firmware recebeu ${recebidos.length - n} comando(s)`)
  verifica('R3', 'a recusa fica registrada com o motivo (atributo de servidor ultimoComandoRecusado)', !!rec && /fora do limite/.test(rec.motivo || ''), JSON.stringify(rec))
  info('R4', 'o que quem chamou recebe quando a rule chain barra (twoway)', `HTTP ${r.status} depois de ${r.ms} ms (timeout pedido: ${TIMEOUT} ms) · ${r.text || '(corpo vazio)'}`)

  // R5 comando que o tipo não tem
  n = recebidos.length
  r = await rpc(ID, 'twoway', { method: 'setMode', params: { mode: 'cool' }, timeout: TIMEOUT })
  await sleep(800)
  rec = await recusa(ID)
  verifica('R5', 'setMode (o tipo valor-alvo não tem) é barrado', recebidos.length === n && /não existe/.test((rec && rec.motivo) || ''), rec && rec.motivo)

  // R6 liga
  n = recebidos.length
  r = await rpc(ID, 'twoway', { method: 'setPower', params: { on: true }, timeout: TIMEOUT })
  verifica('R6', 'setPower {on: true} passa', r.status === 200 && recebidos.length === n + 1, `HTTP ${r.status} · ${JSON.stringify(r.json)}`)

  // R7 mudar o limite no atributo muda a decisão, sem mexer na rule chain
  await setAttrs(ID, { limites: { qty: 'temperatura', min: 17, max: 40 } })
  await sleep(500)
  n = recebidos.length
  r = await rpc(ID, 'twoway', { method: 'setTarget', params: { value: 35 }, timeout: TIMEOUT })
  verifica('R7', 'com o máximo trocado para 40 só no atributo, setTarget 35 passa (a rule chain é a mesma)', r.status === 200 && recebidos.length === n + 1, `HTTP ${r.status}`)

  // R8 oneway fora do limite
  await setAttrs(ID, { limites: { qty: 'temperatura', min: 17, max: 30 } })
  await sleep(500)
  n = recebidos.length
  r = await rpc(ID, 'oneway', { method: 'setTarget', params: { value: 50 }, timeout: TIMEOUT })
  await sleep(800)
  verifica('R8', 'oneway (o padrão dos botões de painel) fora do limite também é barrado', recebidos.length === n, `firmware recebeu ${recebidos.length - n}`)
  info('R9', 'o que quem chamou recebe no oneway barrado', `HTTP ${r.status} depois de ${r.ms} ms · ${r.text || '(corpo vazio)'}`)

  // R10 persistente: quem chamou pode consultar a situação do comando depois
  // (rota nova /api/rpc; a antiga /api/plugins/rpc ignora "persistent")
  r = await rpc(ID, 'oneway', { method: 'setTarget', params: { value: 50 }, persistent: true, timeout: TIMEOUT, expirationTime: Date.now() + 8000 }, '/api/rpc')
  const rpcId = r.json && r.json.rpcId
  const st1 = rpcId ? (await T('GET', '/api/rpc/persistent/' + rpcId)).json : null
  await sleep(10000)
  const st = rpcId ? (await T('GET', '/api/rpc/persistent/' + rpcId)).json : null
  info('R10', 'comando persistente barrado: situação logo depois e 10 s depois', `HTTP ${r.status} em ${r.ms} ms · rpcId ${rpcId ? rpcId.slice(0, 8) + '…' : '—'} · status ${st1 ? st1.status : '—'} → ${st ? st.status : '—'}`)
  r = await rpc(ID, 'oneway', { method: 'setTarget', params: { value: 22 }, persistent: true, timeout: TIMEOUT, expirationTime: Date.now() + 8000 }, '/api/rpc')
  const okId = r.json && r.json.rpcId
  await sleep(2000)
  const stOk = okId ? (await T('GET', '/api/rpc/persistent/' + okId)).json : null
  info('R10b', 'comando persistente liberado, para comparar', `HTTP ${r.status} · status ${stOk ? stOk.status : '—'}`)

  // R11 sem tipo: só leitura
  await T('DELETE', `/api/plugins/telemetry/DEVICE/${ID}/SERVER_SCOPE?keys=tipoAtuador`)
  await sleep(500)
  n = recebidos.length
  r = await rpc(ID, 'twoway', { method: 'setPower', params: { on: false }, timeout: TIMEOUT })
  await sleep(800)
  rec = await recusa(ID)
  verifica('R11', 'sem tipoAtuador, o dispositivo fica só para leitura: nenhum comando passa', recebidos.length === n && /só leitura/.test((rec && rec.motivo) || ''), rec && rec.motivo)
} finally {
  cli.end(true)
  if (!MANTER) await limpar()
}

const pasta = join(AQUI, 'resultados')
mkdirSync(pasta, { recursive: true })
writeFileSync(join(pasta, `37-validacao-atuador-${new Date().toISOString().replace(/[:.]/g, '-')}.json`), JSON.stringify(resultados, null, 2))
const testes = resultados.filter(r => !r.info)
console.log(`\n${testes.filter(r => r.ok).length}/${testes.length} PASS`)
