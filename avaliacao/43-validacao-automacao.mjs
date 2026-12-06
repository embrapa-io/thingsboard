// Validação da arquitetura das automações, antes de implementar no Embrapa I/O. Usa o que o 42 --instalar pôs.
//
//   M. comando ao vivo × automação: o comando vale até o próximo cruzamento de limite (sem pausa)
//   I. atuador conferido pelo id: o nome acha o dispositivo, mas o id da regra tem de bater
//   U. regra alterada na Central com o Edge desligado: vale depois que a conexão volta
//   S. conta de serviço própria ("Serviço · Automação"): faz o que precisa e nada além (criada e apagada aqui)
//
//   node 43-validacao-automacao.mjs [--so-servico]
import { execFileSync } from 'node:child_process'
import { writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { T, call, list, page, must, sleep } from '../rbac/lib.mjs'

const AQUI = dirname(fileURLToPath(import.meta.url))
const LOCALIDADE = 'Campo experimental Fazenda Nhumirim'
const SENSOR = { id: 'd8aeeab0-805a-11f1-8437-03b581bdbdfe', nome: 'Medidor_Nivel_Reservatorio_Pantanal_02' }
const VALVULA = { id: 'd91af2f0-805a-11f1-8437-03b581bdbdfe', nome: 'Valvula_Agua_Remota_Pantanal_01' }
const EDGE_CONTAINER = 'thingsboard_edge-edge-1'
const REDE_CENTRAL = 'io_thingsboard'
const SERVICO = { papel: 'Serviço · Automação (teste 43)', grupo: 'Serviço · Automação (teste 43)', conta: 'servico.automacao.teste43@embrapa.local' }
// criar relação exige WRITE na entidade de origem (o asset); WRITE em asset também deixa renomear a localidade
const PERMISSOES = { ASSET: ['READ', 'WRITE', 'READ_ATTRIBUTES', 'WRITE_ATTRIBUTES'], DEVICE: ['READ'] }
const SO_SERVICO = process.argv.includes('--so-servico')

const resultados = []
const verifica = (id, texto, ok, detalhe = '') => { resultados.push({ id, texto, ok, detalhe }); console.log(`${ok ? 'PASS' : 'FALHA'} ${id} — ${texto}${detalhe ? ' | ' + detalhe : ''}`) }
const info = (id, texto, detalhe) => { resultados.push({ id, texto, info: true, detalhe }); console.log(`INFO ${id} — ${texto} | ${detalhe}`) }
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim()
const sql = q => docker('exec', 'thingsboard_edge-db-1', 'psql', '-U', 'edge', '-d', 'edge', '-At', '-c', q)
const esperar = async (cond, ms, passo = 2000) => { const fim = Date.now() + ms; while (Date.now() < fim) { if (await cond()) return true; await sleep(passo) } return false }
const resumo = r => `HTTP ${r.status}${r.status === 200 ? '' : ' ' + ((r.json && r.json.message) || '').slice(0, 110)}`

const asset = list(await T('GET', `/api/tenant/assets?pageSize=50&page=0&textSearch=${encodeURIComponent(LOCALIDADE)}`)).find(a => a.name === LOCALIDADE)
const edge = list(await T('GET', '/api/edges' + page)).find(e => e.name === 'Edge01')
const token = (await T('GET', `/api/device/${SENSOR.id}/credentials`)).json.credentialsId
const ler = valores => fetch(`http://127.0.0.1:9190/api/v1/${token}/telemetry`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(valores) }).then(r => r.status)
const valvulaNoEdge = desde => sql(`select t.ts, t.bool_v from ts_kv t join key_dictionary k on k.key_id = t.key where t.entity_id = '${VALVULA.id}' and k.key = 'valveOpen' and t.ts > ${desde} order by t.ts`)
  .split('\n').filter(Boolean).map(l => { const [ts, b] = l.split('|'); return { ts: Number(ts), aberta: b === 't' } })
const vira = async (aberta, desde, ms = 30000) => { let p = null; await esperar(async () => { p = valvulaNoEdge(desde).find(x => x.aberta === aberta); return !!p }, ms); return p }
const valvulaNaCentral = async () => { const r = (((await T('GET', `/api/plugins/telemetry/DEVICE/${VALVULA.id}/values/timeseries?keys=valveOpen`)).json || {}).valveOpen || [])[0]; return r ? String(r.value) === 'true' : null }
const edgeAtivo = async () => (((await T('GET', `/api/plugins/telemetry/EDGE/${edge.id.id}/values/attributes/SERVER_SCOPE?keys=active`)).json || []).find(x => x.key === 'active') || {}).value
const regraNoEdge = trecho => sql(`select count(*) from attribute_kv a join key_dictionary k on k.key_id = a.attribute_key where a.entity_id = '${asset.id.id}' and k.key = 'automacoes' and a.json_v::text like '%${trecho}%';`) === '1'
const gravar = async regras => {
  must(await T('POST', `/api/plugins/telemetry/ASSET/${asset.id.id}/attributes/SERVER_SCOPE`, { automacoes: regras }), 'gravar regras')
  await T('DELETE', `/api/plugins/telemetry/DEVICE/${SENSOR.id}/SERVER_SCOPE?keys=automacaoEstado`)
}
const regra = (id, chave, valor, extra = {}) => ({
  id, nome: 'teste 43 ' + id, ativa: true,
  quando: { tipo: 'condicao', sensor: SENSOR.id, chave, operador: '>', valor },
  acao: { dispositivo: VALVULA.id, nome: VALVULA.nome, metodo: 'setValve', parametros: { open: false } },
  desfazer: { operador: '<', valor: 70, parametros: { open: true } },
  intervaloMinimoSeg: 0, ...extra
})
const abrir = () => T('POST', `/api/plugins/rpc/twoway/${VALVULA.id}`, { method: 'setValve', params: { open: true }, timeout: 10000 })

const inicial = await valvulaNaCentral()
let desconectado = false
const temporarios = {}
try {
  if (!SO_SERVICO) {
  // ---------------- M. comando ao vivo × automação
  await abrir()
  await gravar([regra('m', 'testeM', 90)])
  await esperar(async () => regraNoEdge('teste 43 m'), 60000)
  let t = Date.now()
  await ler({ testeM: 95 })
  let p = await vira(false, t)
  verifica('M1', 'nível 95: a automação fecha a válvula', !!p)
  t = Date.now()
  const manual = await abrir()
  p = await vira(true, t)
  verifica('M2', 'o pesquisador abre a válvula ao vivo (comando direto)', manual.status === 200 && !!p, resumo(manual))
  t = Date.now()
  await ler({ testeM: 96 })
  p = await vira(false, t, 15000)
  verifica('M3', 'nível ainda acima de 90: a automação não desfaz o comando ao vivo', !p, p ? 'fechou de novo' : 'continuou aberta')
  await ler({ testeM: 65 })
  await sleep(3000)
  t = Date.now()
  await ler({ testeM: 92 })
  p = await vira(false, t)
  verifica('M4', 'depois de cair abaixo de 70 e subir de novo (novo cruzamento), a automação volta a fechar', !!p)

  // ---------------- I. atuador conferido pelo id
  await abrir()
  // o nome aponta para a válvula, mas o id é de outro dispositivo da localidade: como se a válvula tivesse sido renomeada
  // e outro dispositivo ficado com o nome antigo
  await gravar([regra('i', 'testeI', 0, { acao: { dispositivo: SENSOR.id, nome: VALVULA.nome, metodo: 'setValve', parametros: { open: false } } })])
  await esperar(async () => regraNoEdge('teste 43 i'), 60000)
  t = Date.now()
  await ler({ testeI: 1 })
  p = await vira(false, t, 20000)
  verifica('I1', 'nome e id do atuador não batem: o comando não sai', !p, p ? 'a válvula fechou' : 'a válvula não mudou')

  // ---------------- U. regra alterada com o Edge desligado
  await abrir()
  await gravar([regra('u', 'testeU', 90)])
  await esperar(async () => regraNoEdge('teste 43 u'), 60000)
  docker('network', 'disconnect', REDE_CENTRAL, EDGE_CONTAINER)
  desconectado = true
  await esperar(async () => (await edgeAtivo()) === false, 90000, 5000)
  // a equipe muda o limite de 90 para 50 enquanto a fazenda está sem conexão
  must(await T('POST', `/api/plugins/telemetry/ASSET/${asset.id.id}/attributes/SERVER_SCOPE`, { automacoes: [regra('u', 'testeU', 50, { nome: 'teste 43 u limite 50' })] }), 'alterar regra')
  t = Date.now()
  await ler({ testeU: 60 })
  p = await vira(false, t, 15000)
  verifica('U1', 'sem conexão, o Edge segue com a regra antiga (60 não passa de 90)', !p, p ? 'fechou' : 'continuou aberta')
  docker('network', 'connect', '--alias', 'edge', REDE_CENTRAL, EDGE_CONTAINER)
  desconectado = false
  const tv = Date.now()
  await esperar(async () => (await edgeAtivo()) === true, 180000, 5000)
  const chegou = await esperar(async () => regraNoEdge('limite 50'), 180000, 3000)
  verifica('U2', 'com a volta, a regra nova chega ao Edge', chegou, `${Math.round((Date.now() - tv) / 1000)} s depois de reconectar`)
  await ler({ testeU: 40 }) // abaixo dos dois limites, para o próximo ser um cruzamento
  await sleep(3000)
  t = Date.now()
  await ler({ testeU: 60 })
  p = await vira(false, t)
  verifica('U3', 'e passa a valer: 60 agora passa de 50 e fecha', !!p)

  }
  // ---------------- S. conta de serviço própria
  const papel = must(await T('POST', '/api/role', { name: SERVICO.papel, type: 'GENERIC', permissions: PERMISSOES }), 'papel')
  temporarios.papel = papel.id.id
  const grupo = must(await T('POST', '/api/entityGroup', { name: SERVICO.grupo, type: 'USER' }), 'grupo')
  temporarios.grupo = grupo.id.id
  must(await T('POST', '/api/groupPermission', { roleId: papel.id, userGroupId: grupo.id }), 'permissão')
  const conta = must(await T('POST', `/api/user?sendActivationMail=false&entityGroupId=${grupo.id.id}`, { email: SERVICO.conta, authority: 'TENANT_ADMIN', firstName: 'Serviço', lastName: 'Automação (teste)' }), 'conta')
  temporarios.conta = conta.id.id
  const tk = (await T('GET', `/api/user/${conta.id.id}/token`)).json.token
  const sa = (method, path, body) => call(method, path, 'Bearer ' + tk, body)
  info('S0', `permissões dadas: ${JSON.stringify(PERMISSOES)}`, '')
  const s1 = await sa('POST', `/api/plugins/telemetry/ASSET/${asset.id.id}/attributes/SERVER_SCOPE`, { automacoesTeste43: [] })
  verifica('S1', 'grava as automações no asset da localidade', s1.status === 200, resumo(s1))
  const rel = { from: asset.id, to: { entityType: 'DEVICE', id: VALVULA.id }, type: 'AutomacaoTeste43', typeGroup: 'COMMON' }
  const s2 = await sa('POST', '/api/v2/relation', rel)
  verifica('S2', 'cria a relação localidade → dispositivo', s2.status === 200, resumo(s2))
  const s3 = await sa('DELETE', `/api/v2/relation?fromId=${asset.id.id}&fromType=ASSET&relationType=AutomacaoTeste43&toId=${VALVULA.id}&toType=DEVICE`)
  verifica('S3', 'apaga a relação', s3.status === 200, resumo(s3))
  const s4 = await sa('POST', `/api/plugins/telemetry/DEVICE/${VALVULA.id}/attributes/SERVER_SCOPE`, { teste43: 1 })
  verifica('S4', 'não grava atributo em dispositivo', s4.status === 403, resumo(s4))
  const s5 = await sa('POST', `/api/plugins/rpc/oneway/${VALVULA.id}`, { method: 'getState', params: {} })
  verifica('S5', 'não manda comando ao atuador', s5.status === 403, resumo(s5))
  const s6 = await sa('GET', `/api/device/${VALVULA.id}/credentials`)
  verifica('S6', 'não lê as credenciais do dispositivo', s6.status === 403, resumo(s6))
  const s7 = await sa('POST', '/api/asset', { name: 'teste43 asset', type: 'teste' })
  verifica('S7', 'não cria nem altera assets (só atributos)', s7.status === 403, resumo(s7))
  if (s7.status === 200) await T('DELETE', `/api/asset/${s7.json.id.id}`)
  await T('DELETE', `/api/plugins/telemetry/ASSET/${asset.id.id}/SERVER_SCOPE?keys=automacoesTeste43`)
} finally {
  if (desconectado) { try { docker('network', 'connect', '--alias', 'edge', REDE_CENTRAL, EDGE_CONTAINER) } catch (err) { console.log('aviso: reconectar o Edge:', err.message) } }
  await T('DELETE', `/api/v2/relation?fromId=${asset.id.id}&fromType=ASSET&relationType=AutomacaoTeste43&toId=${VALVULA.id}&toType=DEVICE`)
  if (temporarios.conta) await T('DELETE', `/api/user/${temporarios.conta}`)
  if (temporarios.grupo) await T('DELETE', `/api/entityGroup/${temporarios.grupo}`)
  if (temporarios.papel) await T('DELETE', `/api/role/${temporarios.papel}`)
  await T('DELETE', `/api/plugins/telemetry/ASSET/${asset.id.id}/SERVER_SCOPE?keys=automacoes`)
  await T('DELETE', `/api/plugins/telemetry/DEVICE/${SENSOR.id}/SERVER_SCOPE?keys=automacaoEstado`)
  if (inicial !== null && (await valvulaNaCentral()) !== inicial) console.log('válvula de volta:', (await T('POST', `/api/plugins/rpc/twoway/${VALVULA.id}`, { method: 'setValve', params: { open: inicial }, timeout: 10000 })).status)
}

const pasta = join(AQUI, 'resultados')
mkdirSync(pasta, { recursive: true })
writeFileSync(join(pasta, `43-validacao-automacao-${new Date().toISOString().replace(/[:.]/g, '-')}.json`), JSON.stringify(resultados, null, 2))
const testes = resultados.filter(r => !r.info)
console.log(`\n${testes.filter(r => r.ok).length}/${testes.length} PASS`)
