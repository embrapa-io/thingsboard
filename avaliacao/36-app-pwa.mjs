// Passo 9 do teste de ponta a ponta: o app de exemplo feito com o boilerplate vuejs-pwa do Embrapa I/O
// (repositório iot/pwa, branch exemplo-pecuaria) lê os sensores do projeto pela chave de aplicação,
// guarda as leituras no navegador (DexieJS/IndexedDB) e continua mostrando tudo sem conexão.
//
// O script:
//   - gera uma chave nova para a aplicação "App PWA de exemplo" em nome do analista de TI (Architect),
//     restrita aos sensores vinculados ao projeto; a chave não é impressa nem gravada;
//   - sobe o build de produção do app (vite preview, com o service worker) e informa a chave nas configurações;
//   - confere os sensores, os gráficos e as leituras guardadas;
//   - corta a rede do navegador, recarrega o app e confere que os dados continuam lá;
//   - religa a rede e confere que a sincronização volta.
// Antes: `npm run build` em ../../pwa. Prints em relatorio-ponta-a-ponta/img/9[0-6]-app-*.png.
// As telas por tema (Início, Rebanho, Ambiente, Água) ficam no 38-app-telas.mjs.
//   node 36-app-pwa.mjs
import { spawn } from 'node:child_process'
import { writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { abrir, sleep } from './_navegador.mjs'
import { login } from './_login.mjs'

const AQUI = dirname(fileURLToPath(import.meta.url))
const PWA = join(AQUI, '..', '..', 'pwa')
const APP = 'http://localhost:4173'
const API = 'http://localhost:8090'
const UNIX = 'pecuaria-corte'
const ANALISTA = 'analista.ti@embrapa.br'
const NOME_APP = 'App PWA de exemplo'

const resultados = []
const verifica = (id, texto, ok, detalhe) => {
  resultados.push({ id, texto, ok, detalhe })
  console.log(`${ok ? 'PASS' : 'FALHA'} ${id} — ${texto}${detalhe ? ' | ' + detalhe : ''}`)
}

// --- a chave, em nome do analista
const { token } = await login(ANALISTA)
const api = async (method, path, body) => {
  const r = await fetch(API + path, { method, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token }, body: body === undefined ? undefined : JSON.stringify(body) })
  return { status: r.status, json: await r.json().catch(() => null) }
}
const vinculados = (await api('GET', `/iot/devices/linked/${UNIX}`)).json
const listaVinculados = Array.isArray(vinculados) ? vinculados : (vinculados.devices || vinculados.linked || [])
const nomesVinculados = listaVinculados.map(d => d.name).sort()
const apps = (await api('GET', `/iot/apps/${UNIX}`)).json.apps
let aplicacao = apps.find(a => a.name === NOME_APP && a.status === 'active')
let chave
if (aplicacao) {
  const r = await api('POST', `/iot/apps/${UNIX}/${aplicacao.id}/key`)
  chave = r.json.key; aplicacao = r.json.app
} else {
  const r = await api('POST', `/iot/apps/${UNIX}`, { name: NOME_APP, description: 'Leitura dos sensores do case pelo app de exemplo (vuejs-pwa)', devices: listaVinculados.map(d => d.deviceId || d.id) })
  chave = r.json.key; aplicacao = r.json.app
}
verifica('K1', 'o analista (Architect) gera a chave do app, restrita aos sensores vinculados', !!chave && aplicacao.devices.length === listaVinculados.length,
  `${aplicacao.devices.length} sensores; comanda ${aplicacao.commandDevices.length}`)
verifica('K2', 'a chave do analista só lê: não comanda nenhum dispositivo (ele não é Responsável)', aplicacao.commandDevices.length === 0)

// --- o app, no build de produção
if (!existsSync(join(PWA, 'dist', 'sw.js'))) { console.error('Rode `npm run build` em ' + PWA); process.exit(1) }
const preview = spawn(process.execPath, [join(PWA, 'node_modules', 'vite', 'bin', 'vite.js'), 'preview'], { cwd: PWA, stdio: 'ignore' })
for (let i = 0; i < 40; i++) { try { await fetch(APP); break } catch { await sleep(500) } }

const loja = `document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('sensores')`

const nav = await abrir(null, { largura: 1366, altura: 900 })
// o aviso "Nova versão disponível" do service worker cobre parte da tela: some antes de cada print
const printTela = nav.print
nav.print = async nome => { await nav.js(`document.querySelectorAll('.v-snackbar').forEach(e => e.remove()); true`); return printTela(nome) }
try {
  await nav.send('Network.enable')
  await nav.send('Page.navigate', { url: APP + '/' })
  await nav.esperar(`!!document.querySelector('.v-application')`)
  await sleep(2500)
  verifica('A1', 'sem chave, o app pede a chave de aplicação', await nav.js(`document.body.innerText.includes('a partir de uma chave de aplicação do projeto')`))
  await nav.print('90-app-sem-chave')

  // configurações: cola a chave e testa
  await nav.send('Page.navigate', { url: APP + '/settings' })
  await nav.esperar(`!!document.querySelector('input[type=password]')`)
  await nav.js(`(() => { const i = document.querySelector('input[type=password]'); i.value = ${JSON.stringify(chave)}; i.dispatchEvent(new Event('input')); return true })()`)
  await sleep(300)
  await nav.js(`[...document.querySelectorAll('button')].find(b => b.innerText.toLowerCase().includes('testar e salvar')).click(); true`)
  const aceita = await nav.esperar(`document.body.innerText.includes('Chave aceita')`)
  verifica('A2', 'a chave é aceita e o app diz quantos sensores ela lê', aceita, aceita ? await nav.js(`document.querySelector('.v-alert').innerText.trim()`) : '')
  await nav.print('91-app-chave-aceita')

  // sensores
  await nav.send('Page.navigate', { url: APP + '/' })
  await nav.esperar(`!!document.querySelector('.v-application')`)
  const sincronizou = await nav.esperar(`(() => { const s = ${loja}; return s && !s.sincronizando && s.ultimaSincronizacao > 0 && s.sensores.length > 0 })()`, 120000)
  const sensores = await nav.js(`${loja}.sensores.map(s => s.name).sort()`)
  verifica('A3', 'o app mostra exatamente os sensores vinculados ao projeto', sincronizou && JSON.stringify(sensores) === JSON.stringify(nomesVinculados), `${sensores.length} sensores`)
  // O que o gateway diz para a mesma chave: o último valor de cada grandeza e quantas leituras ela tem
  // nas 24 h que o app buscou na primeira sincronização.
  const janela = await nav.js(`(() => { const s = ${loja}; return { fim: s.ultimaSincronizacao, sensores: s.sensores.map(x => ({ id: x.id, name: x.name, keys: [...x.keys] })) } })()`)
  const gw = async (path) => (await fetch(APP + '/applications/telemetry' + path, { headers: { 'X-API-Key': chave } })).json()
  const recentes = [], esperado = {}
  for (const s of janela.sensores) {
    const ultimos = await gw(`/DEVICE/${s.id}/values/timeseries?keys=${s.keys.join(',')}`)
    const contagem = await gw(`/DEVICE/${s.id}/values/timeseries?keys=${s.keys.join(',')}&startTs=${janela.fim - 864e5}&endTs=${janela.fim}&agg=COUNT&interval=${864e5}`)
    for (const k of s.keys) {
      if ((ultimos[k] || [])[0] && ultimos[k][0].ts > janela.fim - 864e5) recentes.push(s.name + ':' + k)
      esperado[s.id + ':' + k] = Number(((contagem[k] || [])[0] || {}).value || 0)
    }
  }
  const comValor = await nav.js(`(() => { const s = ${loja}; return s.sensores.flatMap(x => x.keys.filter(k => (s.ultimos[x.id] || {})[k]).map(k => x.name + ':' + k)) })()`)
  const faltam = recentes.filter(r => !comValor.includes(r))
  verifica('A4', 'toda grandeza com leitura nas últimas 24 h aparece com o último valor', faltam.length === 0,
    `${comValor.length} de ${recentes.length}${faltam.length ? '; faltam ' + faltam.join(', ') : ''}`)
  const porGrandeza = await nav.js(`new Promise(r => { const q = indexedDB.open('iot'); q.onsuccess = () => { const out = {}; const c = q.result.transaction('leitura').objectStore('leitura').openCursor(); c.onsuccess = () => { const cur = c.result; if (!cur) { q.result.close(); return r(out) } if (cur.value.ts > ${janela.fim} - 864e5 && cur.value.ts <= ${janela.fim}) out[cur.value.device + ':' + cur.value.key] = (out[cur.value.device + ':' + cur.value.key] || 0) + 1; cur.continue() } } })`)
  const divergentes = Object.entries(esperado).filter(([k, n]) => (porGrandeza[k] || 0) < n)
  const total = Object.values(porGrandeza).reduce((a, b) => a + b, 0)
  verifica('A5', 'o banco local (IndexedDB) tem todas as leituras das últimas 24 h que o gateway informa', divergentes.length === 0,
    `${total.toLocaleString('pt-BR')} leituras guardadas; gateway: ${Object.values(esperado).reduce((a, b) => a + b, 0).toLocaleString('pt-BR')}${divergentes.length ? '; diverge em ' + divergentes.length : ''}`)
  await sleep(1500)
  await nav.print('92-app-sensores')

  // um sensor, com gráficos
  const valvula = await nav.js(`${loja}.sensores.find(s => s.name.startsWith('Valvula')).id`)
  await nav.send('Page.navigate', { url: APP + '/sensor/' + valvula })
  const graficos = await nav.esperar(`document.querySelectorAll('canvas').length === 3`, 20000)
  verifica('A6', 'a tela do sensor desenha um gráfico por grandeza (válvula: estado, vazão, pressão)', graficos, `${await nav.js(`document.querySelectorAll('canvas').length`)} gráficos`)
  await sleep(1500)
  await nav.print('93-app-sensor-valvula')

  // o service worker precisa estar no controle da página antes de cortar a rede
  await nav.send('Page.reload')
  await sleep(2500)
  await nav.esperar(`(() => { try { const s = ${loja}; return s.sensores.length > 0 && !s.sincronizando } catch { return false } })()`, 30000)
  const sw = await nav.esperar(`!!(navigator.serviceWorker && navigator.serviceWorker.controller)`, 30000)
  verifica('A7', 'o service worker do PWA guarda a interface do app', sw)
  const antes = await nav.js(`${loja}.ultimaSincronizacao`)

  // sem rede
  await nav.send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 })
  await nav.send('Page.navigate', { url: APP + '/' })
  await sleep(2500) // a página anterior ainda responde logo depois do navigate
  const abriu = await nav.esperar(`(() => { try { return ${loja}.sensores.length > 0 } catch { return false } })()`, 20000)
  if (!abriu) {
    console.log('sem rede, a página não abriu:', await nav.js(`({ href: location.href, texto: document.body ? document.body.innerText.slice(0, 300) : '', sw: !!(navigator.serviceWorker && navigator.serviceWorker.controller) })`))
    await nav.print('_depuracao-sem-rede')
    throw new Error('o app não abriu sem rede')
  }
  const offline = await nav.js(`({ online: navigator.onLine, sensores: ${loja}.sensores.length, aviso: document.body.innerText.includes('Sem conexão') })`)
  verifica('B1', 'sem rede, o app abre e mostra os sensores guardados, com o aviso "Sem conexão"', abriu && !offline.online && offline.sensores === sensores.length && offline.aviso,
    `online=${offline.online}, ${offline.sensores} sensores, aviso=${offline.aviso}`)
  // os ícones são uma fonte (Material Design Icons); sem rede, ela precisa sair do cache do service worker
  const icones = await nav.js(`document.fonts.ready.then(() => [...document.fonts].some(f => f.family.includes('Material Design Icons') && f.status === 'loaded'))`)
  verifica('B4', 'sem rede, os ícones continuam aparecendo (a fonte de ícones sai do cache)', icones)
  await sleep(1500)
  await nav.print('94-app-sem-conexao')

  const nivel = await nav.js(`${loja}.sensores.find(s => s.name.startsWith('Medidor_Nivel')).id`)
  await nav.js(`document.querySelector('#app').__vue_app__.config.globalProperties.$router.push('/sensor/${nivel}'); true`)
  const graficosOffline = await nav.esperar(`document.querySelectorAll('canvas').length === 3`, 20000)
  verifica('B2', 'sem rede, os gráficos do reservatório do Pantanal saem do banco local', graficosOffline)
  await sleep(1500)
  await nav.print('95-app-sem-conexao-reservatorio')

  // a rede volta
  await nav.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 })
  const voltou = await nav.esperar(`(() => { const s = ${loja}; return s.online && !s.sincronizando && s.ultimaSincronizacao > ${antes} })()`, 30000)
  verifica('B3', 'quando a rede volta, o app sincroniza sozinho', voltou)

  // celular
  await nav.send('Emulation.setDeviceMetricsOverride', { width: 412, height: 860, deviceScaleFactor: 2, mobile: true })
  await nav.js(`document.querySelector('#app').__vue_app__.config.globalProperties.$router.push('/'); true`)
  await sleep(2500)
  await nav.print('96-app-celular')
  if (nav.erros.length) console.log('erros no navegador:', nav.erros.slice(0, 5))
} finally {
  nav.fechar()
  preview.kill()
}

const pasta = join(AQUI, 'resultados')
mkdirSync(pasta, { recursive: true })
writeFileSync(join(pasta, `36-app-pwa-${new Date().toISOString().replace(/[:.]/g, '-')}.json`), JSON.stringify(resultados, null, 2))
console.log(`\n${resultados.filter(r => r.ok).length}/${resultados.length} PASS`)
