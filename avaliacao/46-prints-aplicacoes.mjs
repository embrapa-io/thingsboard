// Prints 90a–90c do relatório (passo 9): o analista abre a aba Aplicações e preenche "Nova aplicação" até o
// botão "Criar e gerar chave", com o próximo clique destacado em vermelho nas etapas do assistente. Cancela no fim: não cria nada.
// O 90d (a chave gerada) vem da criação real da aplicação e não é refeito aqui.
//   node 46-prints-aplicacoes.mjs
import { abrir, sleep, noTexto } from './_navegador.mjs'

const UNIX = 'pecuaria-corte'
const HOME = `typeof vm.projectIot === 'function' && typeof vm.projectTeam === 'function'`
const IOT = `typeof vm.handleAssetChange === 'function' && typeof vm.linkSelected === 'function'`
const APPS = `typeof vm.openWizard === 'function' && typeof vm.closeWizard === 'function'`

const nav = await abrir('analista.ti@embrapa.br')
let ok = true
try {
  await nav.inicio()
  await nav.vm(HOME, `vm.projectIot(vm.projects.find(p => p.unix === ${JSON.stringify(UNIX)})); return true`)
  await nav.esperar(`(window.__vm(vm => ${IOT}) || {}).loadingAssets === false`, 20000)
  await nav.vm(IOT, `vm.tab = 3; return true`)
  await nav.esperar(`!!window.__vm(vm => ${APPS})`, 20000)
  await sleep(3000)
  await nav.print('90a-analista-aba-aplicacoes')

  await nav.vm(APPS, `vm.openWizard(); vm.wizard.name = 'App PWA de exemplo'; vm.wizard.description = 'Leitura dos sensores do case pelo app de exemplo (vuejs-pwa)'; return true`)
  await sleep(1200)
  await nav.print('90b-analista-nova-aplicacao-identificacao', { destacar: noTexto('.v-dialog--active .v-btn', 'Continuar') })

  await nav.vm(APPS, `vm.next(); vm.wizard.all = false; vm.wizard.devices = vm.devices.map(d => d.id); return vm.devices.length`)
  await sleep(1200)
  const marcados = await nav.vm(APPS, `return vm.wizard.devices.length`)
  if (marcados !== 7) { ok = false; console.log(`FALHA: esperava 7 sensores marcados, veio ${marcados}`) }
  await nav.print('90c-analista-nova-aplicacao-sensores', { destacar: noTexto('.v-dialog--active .v-btn', 'Criar e gerar chave') })
  await nav.vm(APPS, `vm.closeWizard(); return true`)
} finally { nav.fechar() }
console.log(ok ? 'ok: 90a, 90b e 90c' : 'com falha')
