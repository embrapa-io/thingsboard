// Papel genérico "Relatórios" (módulo Relatórios do PE: modelos, geração e agendamento) em todos os grupos
// "<localidade> · Responsáveis" de todas as Unidades. A regra "Embrapa · Criar laboratório" já dá o papel às
// localidades novas; este script cobre as que já existiam e confere que nenhuma ficou sem.
// O relatório só traz o que a pessoa já lê no ThingsBoard. Equipe e gestores não recebem. É idempotente.
//
//   node relatorios.mjs              mostra o que faria
//   node relatorios.mjs --aplicar    cria o papel se faltar e o atribui aos grupos que ainda não o têm
//   node relatorios.mjs --remover    tira o papel de todos os grupos de Responsáveis
import { T, list, page, must, msg, PAPEIS } from './lib.mjs'

const PAPEL = PAPEIS.relatorios.name
const APLICAR = process.argv.includes('--aplicar')
const REMOVER = process.argv.includes('--remover')

let papel = list(await T('GET', `/api/roles?pageSize=100&page=0&textSearch=${encodeURIComponent(PAPEL)}`)).find(r => r.name === PAPEL)
if (!papel) {
  console.log(`criar o papel genérico "${PAPEL}"`)
  if (APLICAR) papel = must(await T('POST', '/api/role', { ...PAPEIS.relatorios, additionalInfo: { description: 'Modelos, geração e agendamento de relatórios. Atribuído aos grupos de Responsáveis.' } }), 'criar papel')
}

let mudou = 0
for (const unidade of list(await T('GET', '/api/customers' + page))) {
  for (const grupo of list(await T('GET', `/api/entityGroups/CUSTOMER/${unidade.id.id}/USER`)).filter(g => g.name.endsWith(' · Responsáveis'))) {
    const atuais = papel ? list(await T('GET', `/api/userGroup/${grupo.id.id}/groupPermissions`)).filter(p => p.roleId && p.roleId.id === papel.id.id) : []
    if (REMOVER) {
      for (const p of atuais) { console.log(`remover de ${unidade.title} | ${grupo.name}`); mudou++; console.log('  ', msg(await T('DELETE', `/api/groupPermission/${p.id.id}`))) }
      continue
    }
    if (atuais.length) { console.log(`já tem      ${unidade.title} | ${grupo.name}`); continue }
    console.log(`atribuir    ${unidade.title} | ${grupo.name}`)
    mudou++
    if (APLICAR) must(await T('POST', '/api/groupPermission', { roleId: papel.id, userGroupId: { entityType: 'ENTITY_GROUP', id: grupo.id.id } }), 'atribuir papel')
  }
}
console.log(`${mudou} grupo(s) ${REMOVER ? 'sem o papel' : APLICAR ? 'com o papel agora' : 'a mudar (só listagem; use --aplicar)'}`)
