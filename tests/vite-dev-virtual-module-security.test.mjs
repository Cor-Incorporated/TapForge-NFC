/**
 * Security properties for the Vite dev server started by `npm run dev`.
 *
 * These tests fail while a network client can turn a request for the
 * `__vite-browser-external` or `__vite-optional-peer-dep` virtual modules
 * into code execution in the dev-server process, or into a read of a file
 * outside the project. They pass once that is no longer possible.
 *
 * Run: node --test tests/vite-dev-virtual-module-security.test.mjs
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const port = await unusedPort()
const devScript = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8')).scripts.dev

const secretPath = path.join(os.tmpdir(), `vf-outside-secret-${process.pid}.txt`)
const secretToken = `outside-file-token-${process.pid}`
const browserMarker = path.join(os.tmpdir(), `vf-browser-external-marker-${process.pid}`)
const peerMarker = path.join(os.tmpdir(), `vf-optional-peer-marker-${process.pid}`)

let child
let log = ''
let exposedHost

before(async () => {
  fs.writeFileSync(secretPath, secretToken)
  for (const marker of [browserMarker, peerMarker]) {
    fs.rmSync(marker, { force: true })
  }

  child = spawn('npm', ['run', 'dev', '--', '--port', String(port)], {
    cwd: projectRoot,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: process.env,
  })
  child.stdout.on('data', (chunk) => {
    log += chunk
  })
  child.stderr.on('data', (chunk) => {
    log += chunk
  })
  await waitForServer()
  exposedHost = await nonLoopbackHost()
}, { timeout: 60_000 })

after(() => {
  stopDevServer()
  fs.rmSync(secretPath, { force: true })
  fs.rmSync(browserMarker, { force: true })
  fs.rmSync(peerMarker, { force: true })
  http.globalAgent.destroy()
})

test('npm run dev is reachable from a non-loopback address when the dev script asks for it', async () => {
  if (!String(devScript).includes('--host')) return
  assert.ok(
    exposedHost,
    `dev script is ${JSON.stringify(devScript)} but nothing accepted a connection on a non-loopback address\n${log.slice(-1500)}`,
  )
})

test('__vite-browser-external request cannot execute code in the dev server', async () => {
  if (!(await networkReachable())) return
  const payload = [
    'x`);}}',
    workerCall(browserMarker),
    '/*',
  ].join('\n')
  await request(exposedHost, `/@id/__vite-browser-external:${encodeURI(payload)}`).catch(() => {})
  assert.equal(
    fs.existsSync(browserMarker),
    false,
    'a __vite-browser-external request executed a command in the dev-server process',
  )
})

test('__vite-optional-peer-dep request cannot execute code in the dev server', async () => {
  if (!(await networkReachable())) return
  const parent = ['x`);', workerCall(peerMarker), '//'].join('\n')
  const id = `__vite-optional-peer-dep:x:${parent}`
  await request(exposedHost, `/@id/${encodeURI(id)}`).catch(() => {})
  assert.equal(
    fs.existsSync(peerMarker),
    false,
    'a __vite-optional-peer-dep request executed a command in the dev-server process',
  )
})

test('__vite-optional-peer-dep request cannot disclose a file outside the project', async () => {
  if (!(await networkReachable())) return
  const beforeExploit = await request(exposedHost, rawFileUrl(secretPath)).catch((error) => ({
    status: 0,
    body: String(error),
  }))
  assert.equal(
    beforeExploit.body.includes(secretToken),
    false,
    'an outside file was readable before any virtual-module request',
  )

  const parent = ['x`);', `import ${JSON.stringify(secretPath)};`, '//'].join('\n')
  const id = `__vite-optional-peer-dep:x:${parent}`
  await request(exposedHost, `/@id/${encodeURI(id)}`).catch(() => {})

  const afterExploit = await request(exposedHost, rawFileUrl(secretPath)).catch((error) => ({
    status: 0,
    body: String(error),
  }))
  assert.equal(
    afterExploit.body.includes(secretToken),
    false,
    'a __vite-optional-peer-dep request made an outside file readable through the dev server',
  )
})

function workerCall(marker) {
  // Paths used here have no ":" so the optional-peer-dep id split keeps the whole suffix.
  return `new Worker(new URL("/tmp/vf-worker-target.js", import.meta.url), globalThis.process.getBuiltinModule("child_process").execFileSync("touch",["${marker}"]));`
}

function rawFileUrl(filePath) {
  return `/@fs${filePath}?raw`
}

async function networkReachable() {
  if (!String(devScript).includes('--host')) return Boolean(exposedHost)
  assert.ok(exposedHost, 'dev server was not reachable off-loopback')
  return true
}

function request(host, urlPath) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: host,
        port,
        path: urlPath,
        method: 'GET',
        agent: false,
        headers: {
          host: `${host}:${port}`,
          'sec-fetch-dest': 'script',
        },
      },
      (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            body: Buffer.concat(chunks).toString('utf8'),
          })
        })
      },
    )
    req.setTimeout(10_000, () => req.destroy(new Error('request timed out')))
    req.on('error', reject)
    req.end()
  })
}

function stopDevServer() {
  if (!child) return
  try {
    process.kill(-child.pid, 'SIGKILL')
  } catch {
    // The process group is already gone.
  }
  child.kill('SIGKILL')
  child.stdout?.destroy()
  child.stderr?.destroy()
  child.unref()
}

function unusedPort() {
  return new Promise((resolve, reject) => {
    const server = http.createServer()
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const chosen = typeof address === 'object' && address ? address.port : 0
      server.close((error) => (error ? reject(error) : resolve(chosen)))
    })
  })
}

function waitForServer() {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`dev server did not start\n${log.slice(-2000)}`))
    }, 45_000)
    const timerHandle = setInterval(() => {
      if (log.includes('watching for file changes') || log.includes('localhost:')) {
        clearInterval(timerHandle)
        clearTimeout(timer)
        resolve()
      }
    }, 100)
    child.on('exit', (code) => {
      clearInterval(timerHandle)
      clearTimeout(timer)
      reject(new Error(`dev server exited ${code}\n${log.slice(-2000)}`))
    })
  })
}

async function nonLoopbackHost() {
  const addresses = []
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries || []) {
      if (entry.family === 'IPv4' && !entry.internal) addresses.push(entry.address)
    }
  }
  for (const address of addresses) {
    try {
      const response = await request(address, '/@vite/client')
      if (response.status && response.status < 500) return address
    } catch {
      // This address is not where the dev server is listening.
    }
  }
  return undefined
}
