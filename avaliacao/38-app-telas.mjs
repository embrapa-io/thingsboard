// Passo 9 do teste de ponta a ponta, parte 2: as telas por tema do app de exemplo "Pecuária de Corte
// Integrada" (repositório iot/pwa, branch exemplo-pecuaria). Confere o que cada aba calcula no próprio
// navegador, a partir das leituras guardadas no IndexedDB:
//   - Início: os três biomas e o quadro de alertas;
//   - Rebanho: temperatura ruminal, pesagens e a distância do colar GPS;
//   - Ambiente: o ITU (índice de temperatura e umidade) confere com a temperatura e a umidade guardadas;
//   - Água: nível do reservatório e estado da válvula;
//   - o seletor de período (24 h / 7 dias) e o layout de celular.
// Gera uma chave nova para "App PWA de exemplo" (analista de TI), que não é impressa nem gravada.
// Antes: `npm run build` em ../../pwa (o 36-app-pwa.mjs tem a mesma exigência).
// Prints em relatorio-ponta-a-ponta/img/97..101-app-*.png.
//   node 38-app-telas.mjs
import { spawn } from 'node:child_process'
import { writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { abrir, sleep, IMG } from './_navegador.mjs'
import { login } from './_login.mjs'

const AQUI = dirname(fileURLToPath(import.meta.url))
const PWA = join(AQUI, '..', '..', 'pwa')
const APP = 'http://localhost:4173'
const API = 'http://localhost:8090'
const UNIX = 'pecuaria-corte'
const NOME_APP = 'App PWA de exemplo'

const resultados = []
const verifica = (id, texto, ok, detalhe = '') => {
  resultados.push({ id, texto, ok, detalhe })
  console.log(`${ok ? 'PASS' : 'FALHA'} ${id} — ${texto}${detalhe ? ' | ' + detalhe : ''}`)
}

const { token } = await login('analista.ti@embrapa.br')
const api = async (method, path, body) => {
  const r = await fetch(API + path, { method, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token }, body: body === undefined ? undefined : JSON.stringify(body) })
  return { status: r.status, json: await r.json().catch(() => null) }
}
const aplicacao = ((await api('GET', `/iot/apps/${UNIX}`)).json.apps || []).find(a => a.name === NOME_APP && a.status === 'active')
if (!aplicacao) { console.error('Rode antes o 36-app-pwa.mjs, que cria a aplicação "' + NOME_APP + '"'); process.exit(1) }
const chave = (await api('POST', `/iot/apps/${UNIX}/${aplicacao.id}/key`)).json.key

if (!existsSync(join(PWA, 'dist', 'sw.js'))) { console.error('Rode `npm run build` em ' + PWA); process.exit(1) }
const preview = spawn(process.execPath, [join(PWA, 'node_modules', 'vite', 'bin', 'vite.js'), 'preview'], { cwd: PWA, stdio: 'ignore' })
for (let i = 0; i < 40; i++) { try { await fetch(APP); break } catch { await sleep(500) } }

const loja = `document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('sensores')`
const router = `document.querySelector('#app').__vue_app__.config.globalProperties.$router`
const nav = await abrir(null, { largura: 1366, altura: 900 })
// print da página inteira (a altura acompanha o conteúdo, até 5000 px)
const printInteiro = async (nome) => {
  await sleep(800)
  // o aviso "Nova versão disponível" do service worker cobre parte da tela
  await nav.js(`document.querySelectorAll('.v-snackbar').forEach(e => e.remove()); true`)
  const altura = await nav.js(`document.querySelector('.v-main').scrollHeight + 64`)
  await nav.send('Emulation.setDeviceMetricsOverride', { width: 1366, height: Math.min(altura, 5000), deviceScaleFactor: 1, mobile: false })
  await sleep(1500)
  await nav.print(nome)
  await nav.send('Emulation.setDeviceMetricsOverride', { width: 1366, height: 900, deviceScaleFactor: 1, mobile: false })
}
try {
  await nav.send('Page.navigate', { url: APP + '/' })
  await nav.esperar(`!!document.querySelector('.v-application')`)
  await nav.js(`localStorage.clear(); indexedDB.deleteDatabase('iot'); localStorage.setItem('chaveAplicacao', ${JSON.stringify(chave)}); true`)
  await nav.send('Page.reload')
  await sleep(1500)
  const sinc = await nav.esperar(`(() => { try { const s = ${loja}; return !s.sincronizando && s.ultimaSincronizacao > 0 && s.sensores.length > 0 } catch { return false } })()`, 120000)
  verifica('S1', 'sincroniza os sensores do case', sinc, String(await nav.js(`${loja}.sensores.length`)) + ' sensores')

  // Início
  await nav.js(`${router}.push('/'); true`); await sleep(1500)
  const inicio = await nav.js(`({ biomas: [...document.querySelectorAll('.v-main .v-card-title')].map(e => e.innerText.trim()), texto: document.querySelector('.v-main').innerText })`)
  verifica('I1', 'Início mostra os três biomas', ['Cerrado', 'Pampa', 'Pantanal'].every(b => inicio.biomas.includes(b)), inicio.biomas.join(' | '))
  verifica('I2', 'Início mostra o quadro de alertas', /Tudo em ordem|alerta/.test(inicio.texto))
  verifica('I3', 'navegação inferior com 5 abas', await nav.js(`document.querySelectorAll('.v-bottom-navigation .v-btn').length === 5`))
  await printInteiro('97-app-inicio')

  // Rebanho
  await nav.js(`${router}.push('/rebanho'); true`); await sleep(2500)
  const reb = await nav.js(`({ canvas: document.querySelectorAll('canvas').length, texto: document.querySelector('.v-main').innerText })`)
  verifica('R1', 'Rebanho: gráficos da temperatura ruminal e das pesagens', reb.canvas === 2, reb.canvas + ' gráficos')
  const dist = (reb.texto.match(/Distância percorrida[^\n]*\n([\d,]+)/) || [])[1]
  verifica('R2', 'Rebanho: distância do colar em 24 h, calculada pela velocidade', !!dist && parseFloat(dist.replace(',', '.')) >= 2 && parseFloat(dist.replace(',', '.')) <= 10, (dist || '?') + ' km')
  verifica('R3', 'Rebanho: sem horas faltando no período (sem aviso de leitura incompleta)', !/h com leitura de/.test(reb.texto))
  await printInteiro('98-app-rebanho')

  // Ambiente: o ITU exibido confere com o calculado a partir da temperatura e da umidade guardadas
  await nav.js(`${router}.push('/ambiente'); true`); await sleep(2500)
  const amb = await nav.js(`(() => { const s = ${loja}; const e = s.sensores.find(x => x.name.startsWith('Estacao')); const u = s.ultimos[e.id]; const T = u.temperature.valor, UR = u.humidity.valor; const itu = 1.8*T+32-(0.55-0.0055*UR)*(1.8*T-26); return { itu: itu.toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 }), T, UR, texto: document.querySelector('.v-main').innerText, canvas: document.querySelectorAll('canvas').length } })()`)
  verifica('A1', 'Ambiente: o ITU exibido confere com a temperatura e a umidade guardadas', amb.texto.includes(amb.itu), `T=${amb.T} UR=${amb.UR} → ITU ${amb.itu}`)
  verifica('A2', 'Ambiente: gráficos do ITU e da umidade do solo', amb.canvas === 2, amb.canvas + ' gráficos')
  await printInteiro('99-app-ambiente')

  // Água
  await nav.js(`${router}.push('/agua'); true`); await sleep(2500)
  const agua = await nav.js(`({ canvas: document.querySelectorAll('canvas').length, texto: document.querySelector('.v-main').innerText })`)
  verifica('G1', 'Água: nível do reservatório e estado da válvula', agua.canvas === 2 && /Aberta|Fechada/.test(agua.texto), agua.canvas + ' gráficos')
  await printInteiro('100-app-agua')

  // 7 dias
  await nav.js(`[...document.querySelectorAll('.v-btn')].find(b => b.textContent.trim() === '7 dias').click(); true`); await sleep(1500)
  verifica('P1', 'o seletor de período muda para 7 dias', await nav.js(`document.querySelector('.v-main').innerText.replace(/\\u00a0/g, ' ').includes('nos últimos 7 dias')`))

  // celular
  await nav.send('Emulation.setDeviceMetricsOverride', { width: 412, height: 860, deviceScaleFactor: 2, mobile: true })
  await nav.js(`${router}.push('/'); true`); await sleep(2000)
  verifica('M1', 'no celular, sem rolagem horizontal', await nav.js(`document.documentElement.scrollWidth <= window.innerWidth`))
  await nav.js(`document.querySelectorAll('.v-snackbar').forEach(e => e.remove()); true`)
  await nav.print('101-app-inicio-celular')

  verifica('E1', 'nenhum erro de JavaScript no navegador', nav.erros.length === 0, nav.erros.slice(0, 3).join(' || '))
} finally {
  nav.fechar()
  preview.kill()
}

const pasta = join(AQUI, 'resultados')
mkdirSync(pasta, { recursive: true })
writeFileSync(join(pasta, `38-app-telas-${new Date().toISOString().replace(/[:.]/g, '-')}.json`), JSON.stringify(resultados, null, 2))
console.log(`\n${resultados.filter(r => r.ok).length}/${resultados.length} PASS`)
console.log('prints em ' + IMG)
