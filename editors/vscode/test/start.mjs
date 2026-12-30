// Start the bundled server and ask it one thing, as an editor does first.
// A bundle that lacks a file ends at once, and in an editor that is silence.
import { spawn } from 'node:child_process'
import { resolve } from 'node:path'

const server = spawn(
  process.execPath,
  [resolve(import.meta.dirname, '../dist/server.mjs'), '--stdio'],
  { stdio: 'pipe' }
)
let answer = ''
let trouble = ''
server.stdout.on('data', chunk => (answer += chunk))
server.stderr.on('data', chunk => (trouble += chunk))
const limit = setTimeout(() => server.kill(), 20_000)

const send = message => {
  const body = JSON.stringify({ jsonrpc: '2.0', ...message })
  server.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
}
// It may be gone already, which the exit code below reports.
server.stdin.on('error', () => {})
send({
  id: 1,
  method: 'initialize',
  params: { processId: null, rootUri: null, capabilities: {} }
})
send({ id: 2, method: 'shutdown' })
send({ method: 'exit' })

const code = await new Promise(done => server.on('exit', done))
clearTimeout(limit)
if (code !== 0 || !answer.includes('"completionProvider"')) {
  throw new Error(`The bundled server does not work (exit ${code}).\n${trouble || answer}`)
}
console.log('ok the bundled server starts and answers')
