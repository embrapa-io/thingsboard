// Passo 6 do teste de ponta a ponta: como o pesquisador do Pantanal conecta o assistente de IA ao MCP do Embrapa I/O.
// Reproduz, num navegador automático, as telas que a pessoa vê quando o cliente de IA (o ChatGPT, no teste) abre o
// login: a janela "Use com o seu assistente de IA" da aba Painéis, a tela de e-mail do MCP, o código no e-mail, a
// tela do código e o "Conectado!". O cliente é registrado como os clientes de IA se registram (registro dinâmico
// do OAuth, com PKCE). No fim, troca o código pelo token e confere que o MCP responde em nome da pessoa.
// Prints em relatorio-ponta-a-ponta/img/57-*.png a 59c-*.png.
//   node 34-conexao-mcp.mjs
import { createHash, randomBytes } from 'node:crypto'
import { writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { abrir, sleep } from './_navegador.mjs'

const UNIX = 'pecuaria-corte'
const PANTANAL = 'pesquisador.pantanal@embrapa.br'
const MCP = 'http://localhost:3940'
const MAIL = 'http://localhost:8025'
// endereço de retorno que o ChatGPT registra para conectores; o login devolve o código para ele
const REDIRECT = 'https://chatgpt.com/connector_platform_oauth_redirect'
const HOME = `typeof vm.projectIot === 'function' && typeof vm.projectTeam === 'function'`
const IOT = `typeof vm.handleAssetChange === 'function' && typeof vm.linkSelected === 'function'`

const resultados = []
const verifica = (id, texto, ok, detalhe) => {
  resultados.push({ id, texto, ok, detalhe })
  console.log(`${ok ? 'PASS' : 'FALHA'} ${id} — ${texto}${detalhe ? ' | ' + detalhe : ''}`)
}

// --- 1. a janela "Use com o seu assistente de IA", na aba Painéis
{
  const nav = await abrir(PANTANAL)
  try {
    await nav.inicio()
    await nav.vm(HOME, `const p = (vm.projects || []).find(p => p.unix === ${JSON.stringify(UNIX)}); if (!p) return false; vm.projectIot(p); return true`)
    await nav.esperar(`!!document.querySelector('.iot-panel')`)
    await nav.esperar(`(window.__vm(vm => ${IOT}) || {}).loadingAssets === false`, 20000)
    await nav.vm(IOT, `vm.tab = 2; return true`)
    await sleep(4000)
    const clicou = await nav.js(`(() => { const b = [...document.querySelectorAll('button')].find(b => b.offsetParent && /Criar com o assistente/.test(b.textContent)); if (!b) return false; b.click(); return true })()`)
    await sleep(1500)
    const endereco = await nav.js(`(() => { const c = document.querySelector('.assistant-code'); return c ? c.textContent.trim() : '' })()`)
    verifica('C1', 'a aba Painéis mostra ao Responsável o endereço do MCP e como conectar', clicou && /^https?:\/\//.test(endereco), endereco)
    await nav.print('57-pantanal-assistente-como-conectar')
  } finally { nav.fechar() }
}

// --- 2. o cliente de IA se registra e abre o login (OAuth com PKCE)
const reg = await fetch(MCP + '/oauth/register', { method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ client_name: 'ChatGPT', redirect_uris: [REDIRECT] }) })
const cliente = await reg.json()
verifica('C2', 'o cliente de IA se registra sozinho no MCP (registro dinâmico)', reg.status === 201 && !!cliente.client_id, String(reg.status))
const verifier = randomBytes(32).toString('base64url')
const challenge = createHash('sha256').update(verifier).digest('base64url')
const state = randomBytes(8).toString('hex')
const autorizar = `${MCP}/oauth/authorize?` + new URLSearchParams({ response_type: 'code', client_id: cliente.client_id,
  redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256', state })

let codigo = null
{
  const nav = await abrir(null, { largura: 1100, altura: 760 })
  try {
    // a página de sucesso redireciona ao cliente depois de 1,2 s; o navegador do teste não sai do MCP
    await nav.send('Page.enable')
    await nav.send('Page.navigate', { url: autorizar })
    await nav.esperar(`!!document.querySelector('input[name=email]')`)
    const pede = await nav.js(`document.querySelector('.client') ? document.querySelector('.client').textContent.replace(/\\s+/g, ' ').trim() : ''`)
    verifica('C3', 'a tela de login diz qual aplicativo pede o acesso e para onde ele vai', /ChatGPT/.test(pede) && /chatgpt\.com/.test(pede), pede)
    await nav.js(`document.querySelector('input[name=email]').value = ${JSON.stringify(PANTANAL)}; true`)
    await nav.print('58-mcp-login-email')
    const pedidoEm = Date.now()
    await nav.js(`document.querySelector('form').submit(); true`)
    await nav.esperar(`!!document.querySelector('input[name=pin]')`)

    // o código chega por e-mail (Mailpit no ambiente de desenvolvimento)
    let msg = null
    for (let i = 0; i < 30 && !msg; i++) {
      await sleep(500)
      const lista = await (await fetch(MAIL + '/api/v1/search?query=' + encodeURIComponent(`to:"${PANTANAL}"`) + '&limit=1')).json()
      const m = lista.messages && lista.messages[0]
      if (m && /^\d{6} é seu código/.test(m.Subject) && new Date(m.Created).getTime() >= pedidoEm - 5000) msg = m
    }
    verifica('C4', 'o código de 6 dígitos chega no e-mail da pessoa', !!msg, msg ? msg.Subject : 'não chegou')
    if (!msg) throw new Error('sem código')
    const pin = /^(\d{6})/.exec(msg.Subject)[1]

    const mail = await abrir(null, { largura: 1100, altura: 760 })
    try {
      await mail.send('Page.navigate', { url: `${MAIL}/view/${msg.ID}` })
      await sleep(3500)
      await mail.print('59a-mcp-codigo-no-email')
    } finally { mail.fechar() }

    await nav.js(`document.querySelector('input[name=pin]').value = ${JSON.stringify(pin)}; true`)
    await nav.print('59b-mcp-digitar-codigo')
    // impede o redirecionamento para o cliente, para o print ficar na tela "Conectado!"
    await nav.js(`document.querySelector('form').submit(); true`)
    await nav.esperar(`/Conectado/.test(document.body.innerText)`, 15000)
    const html = await nav.js(`document.documentElement.outerHTML`)
    await nav.js(`window.stop(); true`)
    await nav.print('59c-mcp-conectado')
    const alvo = /window\.location\.href = ("[^"]+")/.exec(html)
    const retorno = alvo ? new URL(JSON.parse(alvo[1].replace(/\\u003c/g, '<'))) : null
    codigo = retorno && retorno.searchParams.get('code')
    verifica('C5', 'depois do código, o MCP devolve ao cliente de IA um código de autorização com o mesmo state',
      !!codigo && retorno.searchParams.get('state') === state && retorno.origin + retorno.pathname === REDIRECT)
  } finally { nav.fechar() }
}

// --- 3. o cliente troca o código pelo token e usa o MCP em nome da pessoa
if (codigo) {
  const tok = await fetch(MCP + '/oauth/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code: codigo, redirect_uri: REDIRECT, client_id: cliente.client_id, code_verifier: verifier }) })
  const t = await tok.json()
  verifica('C6', 'o cliente troca o código pelo token de acesso, com o verificador PKCE', tok.status === 200 && !!t.access_token, `${tok.status}, expira em ${t.expires_in} s`)

  const rpc = async (id, method, params) => {
    const r = await fetch(MCP + '/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer ' + t.access_token },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }) })
    const texto = await r.text()
    const linha = texto.split('\n').find(l => l.startsWith('data:'))
    return { status: r.status, json: JSON.parse(linha ? linha.slice(5) : texto) }
  }
  await rpc(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'teste', version: '1' } })
  const ferramentas = await rpc(2, 'tools/list', {})
  const nomes = (ferramentas.json.result?.tools || []).map(f => f.name)
  verifica('C7', 'com o token, o cliente vê as ferramentas de painéis do MCP', nomes.includes('list_sensors') && nomes.includes('create_dashboard'), nomes.join(', '))
  const sensores = await rpc(3, 'tools/call', { name: 'list_sensors', arguments: {} })
  const conteudo = JSON.stringify(sensores.json.result || sensores.json)
  verifica('C8', 'o MCP lista os sensores que a pessoa vê, como se fosse ela', /Nhumirim|Pantanal/.test(conteudo), conteudo.slice(0, 160))
  const semToken = await fetch(MCP + '/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/list', params: {} }) })
  verifica('C9', 'sem token, o MCP recusa (401)', semToken.status === 401, String(semToken.status))
}

const pasta = join(dirname(fileURLToPath(import.meta.url)), 'resultados')
mkdirSync(pasta, { recursive: true })
writeFileSync(join(pasta, `34-conexao-mcp-${new Date().toISOString().replace(/[:.]/g, '-')}.json`), JSON.stringify(resultados, null, 2))
console.log(`\n${resultados.filter(r => r.ok).length}/${resultados.length} PASS`)
