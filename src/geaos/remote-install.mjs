// Remote install over Wi-Fi: the CLI side of the routes a GeaOS Home serves on
// its HTTP server (@geastack/geaos hosts/esp32/geapp_http.cpp, port 8080).
//
//   GET    /apps                         installed apps and volumes
//   POST   /apps/install[?volume=<id>]   body: a .geapp package
//   DELETE /apps/<id>                     uninstall
import { readFileSync } from 'node:fs'

import { CliError, ExitCode } from '../errors.mjs'

export const kHomePort = 8080

export function homeUrl(host, route) {
  const base = /^https?:\/\//.test(host) ? host.replace(/\/+$/, '') : `http://${host}${/:\d+$/.test(host) ? '' : `:${kHomePort}`}`
  return `${base}${route}`
}

async function request(host, route, init = {}, { fetchImpl = globalThis.fetch, timeoutMs = 120000 } = {}) {
  const url = homeUrl(host, route)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  let response
  try {
    response = await fetchImpl(url, { ...init, signal: controller.signal })
  } catch (error) {
    throw new CliError(`Cannot reach Home at ${url}: ${error?.cause?.message || error.message}. Is the board on Wi-Fi (gea devctl settings set wifi.enabled true)?`, ExitCode.targetUnavailable)
  } finally {
    clearTimeout(timer)
  }
  const text = await response.text()
  let body
  try {
    body = JSON.parse(text)
  } catch {
    throw new CliError(`Home at ${url} answered ${response.status} with something that is not JSON: ${text.slice(0, 200)}`, ExitCode.deployFailed)
  }
  if (!response.ok || body.ok === false) throw new CliError(`Home refused: ${body.error || `HTTP ${response.status}`}`, ExitCode.deployFailed)
  return body
}

export function remoteList(host, options) {
  return request(host, '/apps', {}, options)
}

export function remoteInstall(host, geappFile, { volume = '', ...options } = {}) {
  const bytes = Buffer.isBuffer(geappFile) ? geappFile : readFileSync(geappFile)
  const route = `/apps/install${volume ? `?volume=${encodeURIComponent(volume)}` : ''}`
  return request(host, route, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: bytes }, options)
}

export function remoteRemove(host, id, options) {
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(id)) throw new CliError(`Not an app id: ${id}`, ExitCode.usage)
  return request(host, `/apps/${id}`, { method: 'DELETE' }, options)
}

// Gea Stack's signed revocation list (signed by its root, outside this CLI) for Home to take.
export function remoteRevocations(host, list, options) {
  return request(host, '/trust/revocations', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(list) }, options)
}

export function formatRemoteList(body) {
  const lines = body.apps.map((app) => `${app.id} ${app.version} ${app.volume} ${app.name}`)
  for (const broken of body.broken || []) lines.push(`broken ${broken.location}: ${broken.reason}`)
  return lines.join('\n')
}
