// Opção C: a relação localidade —Automacao→ dispositivo nasce e morre com o grupo "<localidade> · Dispositivos".
// Quem cria é o próprio ThingsBoard (rule chain, com permissão de sistema); a conta de serviço das automações não
// precisa de escrita em dispositivo. A relação diz onde o dispositivo está, e as automações só a leem.
//
//   evento "Added to Group"     → cria a relação a partir da localidade do nome do grupo (tira a anterior, se houver)
//   evento "Removed from Group" → apaga a relação com aquela localidade
//
//   node 44-relacao-localidade.mjs --instalar   rule chain, ligação na raiz da Central e carga inicial
//   node 44-relacao-localidade.mjs              os testes
//   node 44-relacao-localidade.mjs --desfazer   tira a rule chain e a ligação (as relações ficam)
import { execFileSync } from 'node:child_process'
import { writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { T, call, list, page, must, sleep } from '../rbac/lib.mjs'

const AQUI = dirname(fileURLToPath(import.meta.url))
const RELACAO = 'Automacao'
const SUFIXO = ' · Dispositivos'
const CADEIA = 'Embrapa · Localidade do dispositivo'
const NO_RAIZ = 'Localidade do dispositivo'
const NHUMIRIM = 'Campo experimental Fazenda Nhumirim'
const LIMNOLOGIA = 'Laboratório de Limnologia'
const RESP = 'pesquisador.pantanal@embrapa.br'

const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim()
const sql = q => docker('exec', 'thingsboard_edge-db-1', 'psql', '-U', 'edge', '-d', 'edge', '-At', '-c', q)
const esperar = async (cond, ms, passo = 1000) => { const fim = Date.now() + ms; while (Date.now() < fim) { if (await cond()) return true; await sleep(passo) } return false }
const raiz = list(await T('GET', `/api/ruleChains${page}&type=CORE`)).find(c => c.root)
const cadeia = async () => list(await T('GET', `/api/ruleChains${page}&type=CORE`)).find(c => c.name === CADEIA)

const montar = () => {
  const nodes = []
  const add = (type, name, configuration, x, y) => { nodes.push({ type: 'org.thingsboard.rule.engine.' + type, name, configuration, additionalInfo: { layoutX: x, layoutY: y }, debugMode: false }); return nodes.length - 1 }
  const grupo = add('filter.TbJsFilterNode', 'Grupo de dispositivos de localidade?', { scriptLang: 'TBEL', jsScript: '', tbelScript:
    `var n = metadata.addedToEntityGroupName != null ? metadata.addedToEntityGroupName : metadata.removedFromEntityGroupName;
return n != null && n.endsWith("${SUFIXO}");` }, 300, 150)
  const nome = add('transform.TbTransformMsgNode', 'Nome da localidade', { scriptLang: 'TBEL', jsScript: '', tbelScript:
    `var n = metadata.addedToEntityGroupName != null ? metadata.addedToEntityGroupName : metadata.removedFromEntityGroupName;
metadata.localidade = n.substring(0, n.length() - ${SUFIXO.length});
return {msg: msg, metadata: metadata, msgType: msgType};` }, 560, 150)
  const tipo = add('filter.TbMsgTypeSwitchNode', 'Entrou ou saiu', { version: 0 }, 820, 150)
  // o grupo de dispositivos e a localidade têm o mesmo prefixo, e nomes de asset são únicos no tenant
  const criar = add('action.TbCreateRelationNode', 'Criar relação', {
    direction: 'TO', relationType: RELACAO, entityType: 'ASSET', entityNamePattern: '${localidade}', entityTypePattern: null,
    createEntityIfNotExists: false, changeOriginatorToRelatedEntity: false, removeCurrentRelations: true // um dispositivo, uma localidade
  }, 1080, 100)
  const apagar = add('action.TbDeleteRelationNode', 'Apagar relação', {
    direction: 'TO', relationType: RELACAO, entityType: 'ASSET', entityNamePattern: '${localidade}', entityTypePattern: null, deleteForSingleEntity: true
  }, 1080, 250)
  return {
    firstNodeIndex: grupo,
    nodes,
    connections: [
      { fromIndex: grupo, toIndex: nome, type: 'True' },
      { fromIndex: nome, toIndex: tipo, type: 'Success' },
      { fromIndex: tipo, toIndex: criar, type: 'Added to Group' },
      { fromIndex: tipo, toIndex: apagar, type: 'Removed from Group' }
    ]
  }
}

async function instalar () {
  let c = await cadeia()
  if (!c) c = must(await T('POST', '/api/ruleChain', { name: CADEIA, type: 'CORE', debugMode: false }), 'rule chain')
  must(await T('POST', '/api/ruleChain/metadata', { ruleChainId: c.id, ...montar() }), 'nós')
  const m = (await T('GET', `/api/ruleChain/${raiz.id.id}/metadata`)).json
  if (!m.nodes.some(n => n.name === NO_RAIZ)) {
    const sw = m.nodes.findIndex(n => n.type.endsWith('TbMsgTypeSwitchNode'))
    m.nodes.push({ type: 'org.thingsboard.rule.engine.flow.TbRuleChainInputNode', name: NO_RAIZ, configuration: { ruleChainId: c.id.id, forwardMsgToDefaultRuleChain: false }, additionalInfo: { layoutX: 900, layoutY: 900 }, debugMode: false })
    for (const tipo of ['Added to Group', 'Removed from Group']) m.connections.push({ fromIndex: sw, toIndex: m.nodes.length - 1, type: tipo })
    must(await T('POST', '/api/ruleChain/metadata', m), 'raiz da Central')
  }
  // carga inicial: os dispositivos que já estão nos grupos não geram evento
  let criadas = 0
  for (const unidade of list(await T('GET', '/api/customers' + page))) {
    for (const g of list(await T('GET', `/api/entityGroups/CUSTOMER/${unidade.id.id}/DEVICE`)).filter(x => x.name.endsWith(SUFIXO))) {
      const localidade = list(await T('GET', `/api/tenant/assets?pageSize=10&page=0&textSearch=${encodeURIComponent(g.name.slice(0, -SUFIXO.length))}`)).find(a => a.name === g.name.slice(0, -SUFIXO.length))
      if (!localidade) { console.log('sem asset para o grupo', g.name); continue }
      for (const d of list(await T('GET', `/api/entityGroup/${g.id.id}/entities?pageSize=1000&page=0`))) {
        must(await T('POST', '/api/v2/relation', { from: localidade.id, to: d.id, type: RELACAO, typeGroup: 'COMMON' }), 'relação')
        criadas++
      }
    }
  }
  console.log(`instalado; carga inicial: ${criadas} relação(ões)`)
}
async function desfazer () {
  const m = (await T('GET', `/api/ruleChain/${raiz.id.id}/metadata`)).json
  const i = m.nodes.findIndex(n => n.name === NO_RAIZ)
  if (i >= 0) {
    m.nodes.splice(i, 1)
    m.connections = m.connections.filter(c => c.toIndex !== i && c.fromIndex !== i).map(c => ({ ...c, fromIndex: c.fromIndex > i ? c.fromIndex - 1 : c.fromIndex, toIndex: c.toIndex > i ? c.toIndex - 1 : c.toIndex }))
    console.log('raiz', (await T('POST', '/api/ruleChain/metadata', m)).status)
  }
  const c = await cadeia()
  if (c) console.log('rule chain', (await T('DELETE', `/api/ruleChain/${c.id.id}`)).status)
}
if (process.argv.includes('--instalar')) { await instalar(); process.exit(0) }
if (process.argv.includes('--desfazer')) { await desfazer(); process.exit(0) }

// ---------------- testes
const resultados = []
const verifica = (id, texto, ok, detalhe = '') => { resultados.push({ id, texto, ok, detalhe }); console.log(`${ok ? 'PASS' : 'FALHA'} ${id} — ${texto}${detalhe ? ' | ' + detalhe : ''}`) }
const pantanal = list(await T('GET', '/api/customers' + page)).find(c => c.title === 'Embrapa Pantanal')
const grupos = list(await T('GET', `/api/entityGroups/CUSTOMER/${pantanal.id.id}/DEVICE`))
const gNhu = grupos.find(g => g.name === NHUMIRIM + SUFIXO)
const gLim = grupos.find(g => g.name === LIMNOLOGIA + SUFIXO)
const asset = async nome => list(await T('GET', `/api/tenant/assets?pageSize=10&page=0&textSearch=${encodeURIComponent(nome)}`)).find(a => a.name === nome)
const aNhu = await asset(NHUMIRIM)
const aLim = await asset(LIMNOLOGIA)
const localidadesDe = async id => ((await T('GET', `/api/relations/info?toId=${id}&toType=DEVICE&relationTypeGroup=COMMON`)).json || []) // lista simples, sem paginação
  .filter(r => r.type === RELACAO).map(r => r.fromName)
const ehSo = async (id, nome) => { const l = await localidadesDe(id); return l.length === 1 && l[0] === nome }
const noEdge = id => sql(`select count(*) from relation where to_id = '${id}' and relation_type = '${RELACAO}' and from_id = '${aNhu.id.id}';`)

if (!(await cadeia())) throw new Error('rode antes com --instalar')
const criados = []
try {
  // equipe técnica / backend põe o dispositivo num grupo
  const d = must(await T('POST', '/api/device', { name: 'teste44-sensor', type: 'default', customerId: pantanal.id }), 'dispositivo')
  criados.push(d.id.id)
  await T('POST', `/api/entityGroup/${gLim.id.id}/addEntities`, [d.id.id])
  verifica('L1', 'entrou no grupo da Limnologia: a relação com a Limnologia é criada', await esperar(() => ehSo(d.id.id, LIMNOLOGIA), 15000), (await localidadesDe(d.id.id)).join(', '))
  // muda de localidade: entra no novo antes de sair do antigo (a ordem mais desfavorável)
  await T('POST', `/api/entityGroup/${gNhu.id.id}/addEntities`, [d.id.id])
  await T('POST', `/api/entityGroup/${gLim.id.id}/deleteEntities`, [d.id.id])
  verifica('L2', 'mudou para o Nhumirim: fica só a relação com o Nhumirim', await esperar(() => ehSo(d.id.id, NHUMIRIM), 15000), (await localidadesDe(d.id.id)).join(', ') || 'nenhuma')
  verifica('L3', 'a relação chega ao Edge (o grupo do Nhumirim está no Edge)', await esperar(async () => noEdge(d.id.id) === '1', 60000, 2000))
  await T('POST', `/api/entityGroup/${gNhu.id.id}/deleteEntities`, [d.id.id])
  verifica('L4', 'saiu do grupo: a relação é apagada', await esperar(async () => (await localidadesDe(d.id.id)).length === 0, 15000), (await localidadesDe(d.id.id)).join(', ') || 'nenhuma')
  verifica('L5', 'e some do Edge também', await esperar(async () => noEdge(d.id.id) === '0', 60000, 2000))

  // o caminho real: o Responsável cadastra o sensor já dentro do grupo da localidade dele
  const u = list(await T('GET', `/api/user/users?pageSize=10&page=0&textSearch=${encodeURIComponent(RESP)}`)).find(x => x.email === RESP)
  const tk = (await T('GET', `/api/user/${u.id.id}/token`)).json.token
  const r = await call('POST', `/api/device?entityGroupId=${gNhu.id.id}`, 'Bearer ' + tk, { name: 'teste44-do-responsavel', type: 'default' })
  if (r.status === 200) criados.push(r.json.id.id)
  verifica('L6', 'o Responsável cadastra o sensor no grupo do Nhumirim: a relação nasce junto', r.status === 200 && await esperar(() => ehSo(r.json.id.id, NHUMIRIM), 15000),
    r.status === 200 ? (await localidadesDe(r.json.id.id)).join(', ') || 'nenhuma relação' : `HTTP ${r.status}`)

  // carga inicial: todo dispositivo de grupo de localidade tem a relação
  let sem = []
  for (const unidade of list(await T('GET', '/api/customers' + page))) {
    for (const g of list(await T('GET', `/api/entityGroups/CUSTOMER/${unidade.id.id}/DEVICE`)).filter(x => x.name.endsWith(SUFIXO))) {
      for (const x of list(await T('GET', `/api/entityGroup/${g.id.id}/entities?pageSize=1000&page=0`))) {
        if (criados.includes(x.id.id)) continue
        if (!(await localidadesDe(x.id.id)).includes(g.name.slice(0, -SUFIXO.length))) sem.push(x.name)
      }
    }
  }
  verifica('L7', 'depois da carga inicial, todos os dispositivos de localidade têm a relação', sem.length === 0, sem.length ? 'sem relação: ' + sem.join(', ') : '')
} finally {
  for (const id of criados) await T('DELETE', `/api/device/${id}`)
}

const pasta = join(AQUI, 'resultados')
mkdirSync(pasta, { recursive: true })
writeFileSync(join(pasta, `44-relacao-localidade-${new Date().toISOString().replace(/[:.]/g, '-')}.json`), JSON.stringify(resultados, null, 2))
console.log(`\n${resultados.filter(r => r.ok).length}/${resultados.length} PASS`)
