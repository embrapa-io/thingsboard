// Passos 2 e 3 do teste de ponta a ponta (planejamento-teste-ponta-a-ponta.md), pela interface do Embrapa I/O:
//   2. o analista de TI cria o projeto (sem repositórios), fica como Architect e convida os três pesquisadores
//      como membros;
//   3. cada pesquisador abre "Dispositivos IoT", escolhe o campo experimental da própria Unidade e vincula os
//      sensores. O analista vê os 7 vinculados, mas não tem localidade nem sensor para vincular.
// Tira os prints em relatorio-ponta-a-ponta/img/ e grava o resultado em resultados/. Pode rodar de novo:
// o projeto, os convites e os vínculos já feitos são reaproveitados.
//   node 27-projeto-e-vinculos.mjs [--refazer]
// --refazer: o analista deixa a equipe só com ele (os vínculos de quem sai são desfeitos, porque ninguém que fica
// é Responsável) e refaz os convites e os vínculos, para regerar os prints. Na primeira rodada depois da quarta
// persona, o pesquisador do Cerrado, que criou o projeto, põe o analista como Architect antes disso.
import { writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { abrir, sleep, noTexto } from './_navegador.mjs'
import { login } from './_login.mjs'

const PROJETO = { name: 'Pecuária de Corte Integrada', unix: 'pecuaria-corte' }
const ANALISTA = 'analista.ti@embrapa.br'
const API = 'http://localhost:8090'
const REFAZER = process.argv.includes('--refazer')
const PESQUISADORES = [
  { bioma: 'cerrado', email: 'pesquisador.gadodecorte@embrapa.br', local: 'Campo experimental – Campo Grande/MS', sensores: ['Estacao_Meteorologica_Cerrado_01', 'Sensor_Rumen_Cerrado_11'] },
  { bioma: 'pampa', email: 'pesquisador.pecuariasul@embrapa.br', local: 'Campo experimental Fazenda Cinco Cruzes – Bagé/RS', sensores: ['Balanca_Passagem_Pampa_03', 'Colar_GPS_Pampa_07', 'Sensor_Solo_Pastagem_Pampa_04'] },
  { bioma: 'pantanal', email: 'pesquisador.pantanal@embrapa.br', local: 'Campo experimental Fazenda Nhumirim', sensores: ['Medidor_Nivel_Reservatorio_Pantanal_02', 'Valvula_Agua_Remota_Pantanal_01'] }
]
const HOME = `typeof vm.projectIot === 'function' && typeof vm.projectTeam === 'function'`
const IOT = `typeof vm.handleAssetChange === 'function' && typeof vm.linkSelected === 'function'`

const resultados = []
const verifica = (id, texto, ok, detalhe) => {
  resultados.push({ id, texto, ok, detalhe })
  console.log(`${ok ? 'PASS' : 'FALHA'} ${id} — ${texto}${detalhe ? ' | ' + detalhe : ''}`)
}
const igual = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort())
const projetoNaHome = nav => nav.vm(HOME, `return (vm.projects || []).some(p => p.unix === ${JSON.stringify(PROJETO.unix)})`)
const abrirDialogo = (nav, metodo) => nav.vm(HOME, `const p = (vm.projects || []).find(p => p.unix === ${JSON.stringify(PROJETO.unix)}); if (!p) return 'sem projeto'; vm.${metodo}(p); return 'ok'`)

const tokens = {}
const apiComo = async (email, method, path, body) => {
  tokens[email] ||= (await login(email)).token
  const r = await fetch(API + path, { method, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tokens[email] }, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await r.text(); let json = null; try { json = JSON.parse(text) } catch {}
  return { status: r.status, json }
}
const projetoDe = async email => { const r = await apiComo(email, 'GET', '/projects'); return (Array.isArray(r.json) ? r.json : []).find(p => p.unix === PROJETO.unix) }

// --- 2. o analista de TI cria o projeto e convida os três pesquisadores
{
  const nav = await abrir(ANALISTA)
  try {
    verifica('P0', 'analista de TI entra no Embrapa I/O', await nav.inicio())
    // tela inicial do analista antes de ter o projeto
    if (!await projetoNaHome(nav)) await nav.print('01-analista-tela-inicial')

    // Preparação (só nas rodadas de refazer): o projeto já existe. Se ainda é do pesquisador do Cerrado, ele põe
    // o analista como Architect; o analista deixa a equipe só com ele, e os convites e vínculos são refeitos.
    const atual = await projetoDe(ANALISTA)
    const ehArchitect = !!atual && atual.team.some(m => m.email === ANALISTA && m.role === 'Maintainer')
    if (!ehArchitect || REFAZER) {
      if (!ehArchitect) {
        const doCerrado = await projetoDe(PESQUISADORES[0].email)
        if (doCerrado) {
          const r = await apiComo(PESQUISADORES[0].email, 'POST', '/team', { unix: PROJETO.unix, team: [...doCerrado.team.filter(m => m.email !== ANALISTA), { email: ANALISTA, role: 'Maintainer' }] })
          console.log(`  (preparação) o pesquisador do Cerrado põe o analista como Architect: ${r.status}`)
        }
      }
      if (await projetoDe(ANALISTA)) {
        const r = await apiComo(ANALISTA, 'POST', '/team', { unix: PROJETO.unix, team: [{ email: ANALISTA, role: 'Maintainer' }] })
        const desfeitos = ((r.json && r.json.devices && r.json.devices.unlink) || []).length
        console.log(`  (preparação) o analista fica sozinho na equipe: ${r.status}, ${desfeitos} vínculos desfeitos`)
      }
      await nav.inicio()
    }

    // O formulário é sempre preenchido (para os prints). Só cria se o projeto ainda não existe; senão, cancela.
    const existia = await projetoNaHome(nav)
    const WIZ = `typeof vm.validateStep1 === 'function'`
    await nav.vm(HOME, `vm.wizard.project = true; return true`)
    await nav.esperar(`!!window.__vm(vm => ${WIZ})`)
    await nav.vm(WIZ, `vm.accept = true; return true`)
    await nav.print('02-analista-criar-projeto-aviso')
    await nav.vm(WIZ, `
      vm.step = 2
      Object.assign(vm.project, ${JSON.stringify(PROJETO)}, { web: false, api: false, doc: false, art: false, bin: false, twa: false })
      vm.ecosystems.livestock = true; vm.checkEcosystem('livestock')
      return true`)
    await sleep(800)
    await nav.print('03-analista-criar-projeto-dados')
    verifica('P1', 'formulário aceita nome, nome Unix e ecossistema Pecuária, sem repositórios', await nav.vm(WIZ, `return vm.validateStep2()`) === true)
    if (!existia) {
      // clica no botão da tela, que só fica habilitado se a validação passa
      const clicou = await nav.js(`(() => { const b = [...document.querySelectorAll('.v-dialog--active button')].find(b => b.offsetParent && /Criar Projeto/.test(b.textContent) && !b.disabled); if (!b) return false; b.click(); return true })()`)
      verifica('P1b', 'botão "Criar Projeto" habilitado e clicado', clicou)
      await nav.esperar(`!!window.__vm(vm => ${HOME}) && window.__vm(vm => ${HOME}).projects.some(p => p.unix === ${JSON.stringify(PROJETO.unix)})`, 30000)
    } else {
      await nav.vm(WIZ, `vm.cancel(); return true`)
      // acerta o ecossistema de um projeto criado antes sem ele, pela mesma rota que o formulário usa
      const r = await fetch(`http://localhost:8090/ecosystem/${PROJETO.unix}`, { method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + nav.token },
        body: JSON.stringify({ agriculture: false, livestock: true, forestry: false, aquaculture: false, industry: false, corporate: false }) })
      verifica('P1c', 'ecossistema Pecuária gravado no projeto existente', r.status === 200, String(r.status))
      await nav.inicio()
    }
    await sleep(2500)
    verifica('P2', 'projeto aparece na tela inicial do analista', await projetoNaHome(nav))
    // a Equipe fica no menu ⋮ do card: o print mostra o menu aberto com "Equipe" destacado
    await nav.js(`${noTexto('.v-card__title .v-btn', 'more_vert')}.click(); true`)
    await sleep(800)
    await nav.print('04-analista-projeto-criado', { destacar: noTexto('.menuable__content__active .v-list-item', 'Equipe') })
    await nav.js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 27, bubbles: true })); true`)
    await sleep(500)

    // convites
    await abrirDialogo(nav, 'projectTeam')
    await nav.esperar(`!!window.__vm(vm => typeof vm.addMember === 'function' && vm.dialog)`)
    await sleep(1500)
    const convidar = PESQUISADORES.map(p => p.email)
    const faltam = await nav.vm(`typeof vm.addMember === 'function'`, `return ${JSON.stringify(convidar)}.filter(e => !vm.team.some(m => m.email === e))`)
    if (faltam.length) {
      for (const [i, email] of faltam.entries()) {
        await nav.vm(`typeof vm.addMember === 'function'`, `vm.editedItem = { email: ${JSON.stringify(email)}, role: 'Developer' }; vm.dialogEdit = true; return true`)
        await sleep(700)
        if (i === 0) await nav.print('05-analista-convidar-pesquisador')
        await nav.vm(`typeof vm.addMember === 'function'`, `vm.addMember(); return true`)
      }
      await sleep(700)
      await nav.print('06-analista-equipe-antes-de-salvar')
      await nav.vm(`typeof vm.addMember === 'function'`, `vm.save(); return true`)
      await nav.esperar(`!window.__vm(vm => typeof vm.addMember === 'function' && vm.dialog)`, 20000)
      await sleep(1500)
    }
    const projetos = await (await fetch('http://localhost:8090/projects', { headers: { Authorization: 'Bearer ' + nav.token } })).json()
    const projeto = (Array.isArray(projetos) ? projetos : projetos.projects || []).find(x => x.unix === PROJETO.unix)
    const time = projeto && Array.isArray(projeto.team) ? projeto.team : []
    const papel = email => (time.find(m => m.email === email) || {}).role
    verifica('P3', 'equipe: o analista como Architect e os três pesquisadores como membros',
      papel(ANALISTA) === 'Maintainer' && convidar.every(e => papel(e) === 'Developer'), time.map(m => `${m.email} (${m.role})`).join(', '))
  } finally { nav.fechar() }
}

// --refazer: cada pesquisador desvincula antes os próprios sensores (como criador do vínculo), para os prints
// de "Disponíveis" mostrarem o estado anterior ao vínculo. Depois da preparação do passo 2 não sobra nada a
// desvincular; fica para o caso de a equipe já estar certa.
if (REFAZER) {
  for (const p of PESQUISADORES) {
    const { token } = await login(p.email)
    const h = { Authorization: 'Bearer ' + token }
    const r = await fetch(`http://localhost:8090/iot/devices/linked/${PROJETO.unix}`, { headers: h })
    const lista = await r.json()
    const meus = (Array.isArray(lista) ? lista : lista.devices || []).filter(d => p.sensores.includes(d.name))
    for (const d of meus) {
      const del = await fetch(`http://localhost:8090/iot/devices/${PROJETO.unix}/${encodeURIComponent(d.id)}`, { method: 'DELETE', headers: h })
      console.log(`  (refazer) ${p.bioma} desvincula ${d.name}: ${del.status}`)
    }
  }
}

// --- 3. cada pesquisador vincula os sensores da própria Unidade
for (const [i, p] of PESQUISADORES.entries()) {
  const nav = await abrir(p.email)
  const n = String(7 + i * 3).padStart(2, '0'), n2 = String(8 + i * 3).padStart(2, '0'), n3 = String(9 + i * 3).padStart(2, '0')
  try {
    await nav.inicio()
    verifica(`V${i}a`, `pesquisador do ${p.bioma} vê o projeto na tela inicial`, await projetoNaHome(nav))
    await nav.print(`${n}-${p.bioma}-tela-inicial`)
    await abrirDialogo(nav, 'projectIot')
    await nav.esperar(`!!document.querySelector('.iot-panel')`)
    await nav.esperar(`(window.__vm(vm => ${IOT}) || {}).loadingAssets === false`, 20000)
    await sleep(1500)

    const locais = await nav.vm(IOT, `return vm.assetOptions.map(a => a.name)`)
    verifica(`V${i}b`, `localidades oferecidas ao pesquisador do ${p.bioma} são só as da Unidade dele`, Array.isArray(locais) && locais.length === 1 && locais[0] === p.local, (locais || []).join(' | '))
    await nav.vm(IOT, `vm.tab = 0; const a = vm.assetOptions.find(a => a.name === ${JSON.stringify(p.local)}); if (a) vm.handleAssetChange(a.id); return !!a`)
    await nav.esperar(`(() => { const vm = window.__vm(vm => ${IOT}); return vm && !vm.loadingAvailable && (vm.available.length > 0 || vm.linked.length > 0) })()`, 25000)
    await sleep(2500)
    const disponiveis = await nav.vm(IOT, `return vm.available.map(d => d.name)`)
    const jaVinculados = await nav.vm(IOT, `return vm.linked.map(d => d.name)`)
    verifica(`V${i}c`, `Disponíveis + Vinculados do ${p.bioma} = sensores da Tabela 3.1 da Unidade`, igual(new Set([...disponiveis, ...jaVinculados.filter(x => p.sensores.includes(x))]), p.sensores), disponiveis.join(', '))
    // a tela vincula pelas caixas de seleção e pelo botão "Vincular" (linkSelected), um ou vários de uma vez
    const marcar = disponiveis.filter(x => p.sensores.includes(x))
    if (marcar.length) {
      await nav.vm(IOT, `vm.selectedForLink = vm.available.filter(d => ${JSON.stringify(marcar)}.includes(d.name)).map(d => d.deviceId); return vm.selectedForLink.length`)
      await sleep(800)
      // print com os sensores marcados e o botão "Vincular" destacado (só quando há o que vincular)
      await nav.print(`${n2}-${p.bioma}-disponiveis`, { destacar: `[...document.querySelectorAll('.v-dialog--active .v-btn')].find(b => b.offsetParent !== null && b.textContent.includes('Vincular') && !b.disabled)` })
      await nav.vm(IOT, `await vm.linkSelected(); return true`)
      await sleep(1500)
    }
    await nav.vm(IOT, `vm.tab = 1; return true`)
    await sleep(3500)
    const vinculados = await nav.vm(IOT, `return vm.linked.map(d => d.name)`)
    verifica(`V${i}d`, `os sensores do ${p.bioma} ficam vinculados ao projeto`, p.sensores.every(s => vinculados.includes(s)), vinculados.join(', '))
    // idem: sem nada vinculado nesta rodada, o print mostraria também os sensores das outras Unidades
    if (marcar.length) await nav.print(`${n3}-${p.bioma}-vinculados`)
    if (nav.erros.length) verifica(`V${i}e`, 'sem erro de JavaScript na página', false, nav.erros.slice(0, 2).join(' / '))
  } finally { nav.fechar() }
}

// --- o analista vê o resultado, mas não vincula: não responde por nenhuma localidade
{
  const nav = await abrir(ANALISTA)
  try {
    await nav.inicio()
    await abrirDialogo(nav, 'projectIot')
    await nav.esperar(`!!document.querySelector('.iot-panel')`)
    await nav.esperar(`(window.__vm(vm => ${IOT}) || {}).loadingAssets === false`, 20000)
    await nav.vm(IOT, `vm.tab = 1; return true`)
    await sleep(3500)
    const vinculados = await nav.vm(IOT, `return vm.linked.map(d => d.name)`)
    const todos = PESQUISADORES.flatMap(p => p.sensores)
    verifica('AN1', 'o analista vê os 7 sensores vinculados ao projeto', todos.every(s => vinculados.includes(s)), `${vinculados.length} vinculados`)
    const locais = await nav.vm(IOT, `return vm.assetOptions.map(a => a.name)`)
    verifica('AN2', 'o analista não tem localidade para escolher nem sensor para vincular', Array.isArray(locais) && locais.length === 0, (locais || []).join(' | ') || 'nenhuma localidade')
    await nav.print('16-analista-vinculados')
    if (nav.erros.length) verifica('AN3', 'sem erro de JavaScript na página do analista', false, nav.erros.slice(0, 2).join(' / '))
  } finally { nav.fechar() }
}

const pasta = join(dirname(fileURLToPath(import.meta.url)), 'resultados')
mkdirSync(pasta, { recursive: true })
writeFileSync(join(pasta, `27-projeto-e-vinculos-${new Date().toISOString().replace(/[:.]/g, '-')}.json`), JSON.stringify(resultados, null, 2))
console.log(`\n${resultados.filter(r => r.ok).length}/${resultados.length} PASS`)
