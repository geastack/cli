// gea app build|install|list|remove: installable apps for a board running a
// GeaOS Home (ESP32 today). The verbs are the everyday names for what
// `gea build --geapp` and `gea devctl apps ...` already do.
//
//   gea app build   --board <alias> [--app] <id> [--home <home-id>]
//   gea app install --board <alias> [--app] <id> | <file.geapp>
//   gea app list    --board <alias>
//   gea app remove  --board <alias> <id>
//
// --wifi (or --host <ip>) does install, list and remove over the network
// instead of USB, through the routes Home serves on port 8080.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { flag, option } from '../args.mjs'
import { createChildEnv } from '../context.mjs'
import { ExitCode, fail } from '../errors.mjs'
import { esp32BuildDir } from '../esp32/build.mjs'
import { exportGeappSdk, installGeappFile } from '../esp32/geapp.mjs'
import { formatRemoteList, remoteInstall, remoteList, remoteRemove, remoteRevocations } from '../geaos/remote-install.mjs'
import { certificateSubject, createIdentity, issueCertificate, publicIdentity, publicIdentityPath, signGeapp, signRevocations } from '../geapp-sign.mjs'
import { discoverHomes } from '../geaos/discover.mjs'
import { buildCommand, devctlCommand, selectBoard } from './board.mjs'

export const appUsage = `Usage:
  gea app build   --board <alias> [--app] <id> [--home <home-id>]   build an installable .geapp against the board's Home
  gea app install --board <alias> [--app] <id>                      build it, then install it on the board
  gea app install --board <alias> <file.geapp>                      install a package built earlier or sent to you
  gea app list    --board <alias>                                   the apps installed on the board
  gea app remove  --board <alias> <id>                              uninstall an app
  gea app sdk     --board <alias> [--out <file.geasdk>]             package the board's Home SDK, so others build apps without building Home
  gea app build   --board <alias> <id> --sdk <file.geasdk>          build against an SDK package instead of a local Home build

  gea app discover                                                  GeaOS Homes on this network (mDNS)
  --wifi            install, list and remove over Wi-Fi (the board's transports.ota.host, else found by mDNS)
  --host <ip>       the same, at this address
  --volume <id>     install onto this volume (Wi-Fi installs)

Signing (Ed25519; devices label apps "verified" when a trusted root vouches for the developer):
  gea app keygen  --developer <id> --out <identity.json>            a new developer identity (keep it secret), and
                                                                    <identity>.public.json, the half to send for a certificate
  gea app certify --root <root.json> --public <developer.public.json> --expires <YYYY-MM-DD> --out <cert.json>
  gea app certify --root <root.json> --developer <id> --key <base64> --expires <YYYY-MM-DD> --out <cert.json>
                                                                    a root vouches for a developer's key (developer program);
                                                                    never takes a private identity
  gea app revoke  --root <root.json> --out <revocations.json> <developer|key>...
                                                                    a root's revocation list (all it revokes, as of now); Homes fetch it when online
  gea app revoke  --list <revocations.json> --wifi|--host <ip>      push a list to a Home now
  gea app sign    <file.geapp> --identity <identity.json> [--certificate <cert.json>]
  gea app build|install ... --identity <identity.json> [--certificate <cert.json>]   sign as part of the build`

function withOptions(parsed, extra, positionals) {
  return { ...parsed, options: { ...parsed.options, ...extra }, positionals }
}

async function remoteHost(ctx, parsed, options) {
  const explicit = option(parsed, 'host', '')
  if (!explicit && !flag(parsed, 'wifi')) return ''
  if (explicit) return String(explicit)
  const selection = selectBoard(ctx, parsed)
  if (selection.otaHost) return selection.otaHost
  // No address configured: ask the network (mDNS _geaos._tcp).
  const homes = (await discoverHomes()).filter((home) => !selection.target || home.board === selection.target)
  if (homes.length === 1) {
    options.stdout(`found ${homes[0].host} at ${homes[0].address}`)
    return `${homes[0].address}:${homes[0].port}`
  }
  if (!homes.length) fail(`No ${selection.target || 'GeaOS'} Home answered on this network. Is it on Wi-Fi? Pass --host <ip>, or set transports.ota.host for the board.`, ExitCode.targetUnavailable)
  fail(`Several ${selection.target} Homes answered (${homes.map((home) => `${home.host} ${home.address}`).join(', ')}); pass --host <ip> for the one you mean.`, ExitCode.usage)
}

export async function appCommand(ctx, parsed, rest, options) {
  const sub = rest[0]
  const args = rest.slice(1)
  const host = ['install', 'list', 'remove', 'uninstall'].includes(sub) ? await remoteHost(ctx, parsed, options) : ''
  if (host) return remoteAppCommand(ctx, parsed, sub, args, host, options)
  switch (sub) {
    case 'discover': {
      const homes = await discoverHomes({ timeoutMs: Number(option(parsed, 'timeout', 3)) * 1000 })
      options.stdout(homes.length ? homes.map((home) => `${home.host} ${home.address}:${home.port} ${home.board} ${home.target} abi=${home.abi}`).join('\n') : 'no GeaOS Home answered')
      return 0
    }
    case 'sdk': {
      const selection = selectBoard(ctx, parsed)
      exportGeappSdk({ ctx, selection, env: createChildEnv(ctx, options.env), homeId: String(option(parsed, 'home', 'home')), out: String(option(parsed, 'out', '') || ''), stdout: options.stdout })
      return 0
    }
    case 'keygen': {
      const developer = String(option(parsed, 'developer', '') || '')
      const out = String(option(parsed, 'out', '') || '')
      if (!developer || !out) fail('gea app keygen expects --developer <id> --out <identity.json>.', ExitCode.usage)
      const file = path.resolve(ctx.cwd, out)
      const publicOut = publicIdentityPath(out)
      const publicFile = path.resolve(ctx.cwd, publicOut)
      if (existsSync(file)) fail(`${out} exists; an identity is never overwritten.`, ExitCode.usage)
      if (existsSync(publicFile)) fail(`${publicOut} exists; an identity is never overwritten.`, ExitCode.usage)
      let identity
      try {
        identity = createIdentity(developer)
      } catch (error) {
        fail(`gea app keygen: ${error.message}`, ExitCode.usage)
      }
      writeFileSync(file, JSON.stringify(identity, null, 2) + '\n', { mode: 0o600 })
      writeFileSync(publicFile, JSON.stringify(publicIdentity(identity), null, 2) + '\n')
      options.stdout(`wrote ${out} for ${developer} (secret: keep it) and ${publicOut} (send this one to be certified); public key ${identity.key}`)
      return 0
    }
    case 'certify': {
      const root = readJsonOption(ctx, parsed, 'root')
      const expires = Date.parse(String(option(parsed, 'expires', '') || ''))
      const out = String(option(parsed, 'out', '') || '')
      if (!Number.isFinite(expires) || !out) fail('gea app certify expects --expires <YYYY-MM-DD> --out <cert.json>.', ExitCode.usage)
      const fromFile = option(parsed, 'public', '') ? 'public' : option(parsed, 'identity', '') ? 'identity' : ''
      const developer = String(option(parsed, 'developer', '') || '')
      const key = String(option(parsed, 'key', '') || '')
      if (!fromFile && !(developer && key)) fail('gea app certify expects --public <developer.public.json>, or --developer <id> --key <base64>.', ExitCode.usage)
      let subject, certificate
      try {
        subject = certificateSubject(fromFile ? readJsonOption(ctx, parsed, fromFile) : { developer, key })
        certificate = issueCertificate(root, subject.developer, subject.key, Math.floor(expires / 1000))
      } catch (error) {
        fail(`gea app certify: ${error.message}`, ExitCode.usage)
      }
      writeFileSync(path.resolve(ctx.cwd, out), JSON.stringify(certificate, null, 2) + '\n')
      options.stdout(`certified ${subject.developer} until ${new Date(expires).toISOString().slice(0, 10)}`)
      return 0
    }
    case 'revoke': {
      const listFile = option(parsed, 'list', '')
      if (listFile) {
        const host = await remoteHost(ctx, parsed, options)
        if (!host) fail('gea app revoke --list pushes to a Home: pass --wifi or --host <ip>.', ExitCode.usage)
        const list = readJsonOption(ctx, parsed, 'list')
        await remoteRevocations(host, list)
        options.stdout(`${host} took the list issued ${new Date(list.issued * 1000).toISOString()} (${list.revoked.length} revoked)`)
        return 0
      }
      const root = readJsonOption(ctx, parsed, 'root')
      const out = String(option(parsed, 'out', '') || '')
      if (!out) fail('gea app revoke expects --out <revocations.json>.', ExitCode.usage)
      let list
      try {
        list = signRevocations(root, args.map(String))
      } catch (error) {
        fail(`gea app revoke: ${error.message}`, ExitCode.usage)
      }
      writeFileSync(path.resolve(ctx.cwd, out), JSON.stringify(list, null, 2) + '\n')
      options.stdout(`wrote ${out}: ${list.revoked.length} revoked, issued ${new Date(list.issued * 1000).toISOString()}`)
      return 0
    }
    case 'sign': {
      const file = args[0]
      if (!file || !/\.geapp$/i.test(file)) fail('gea app sign expects a .geapp file.', ExitCode.usage)
      signFile(ctx, parsed, path.resolve(ctx.cwd, file), options)
      return 0
    }
    case 'build': {
      const status = await buildCommand(ctx, withOptions(parsed, { geapp: true }, args), args, options)
      if (!status && option(parsed, 'identity', '')) signFile(ctx, parsed, builtPackage(ctx, parsed, args, options), options)
      return status
    }
    case 'install': {
      const target = option(parsed, 'app', '') || args[0]
      if (target && /\.geapp$/i.test(String(target))) {
        const selection = selectBoard(ctx, parsed)
        if (selection.adapter !== 'esp32-idf') fail('gea app install takes a .geapp for ESP32 boards running Home.', ExitCode.usage)
        const manifest = installGeappFile({ ctx, selection, env: createChildEnv(ctx, options.env), geappFile: path.resolve(ctx.cwd, String(target)), stdout: options.stdout })
        options.stdout(`installed ${manifest.id} ${manifest.version || ''}`.trim())
        return 0
      }
      if (option(parsed, 'identity', '')) {
        // Built, signed, then installed as the signed package.
        const status = await buildCommand(ctx, withOptions(parsed, { geapp: true }, args), args, options)
        if (status) return status
        const geappFile = builtPackage(ctx, parsed, args, options)
        signFile(ctx, parsed, geappFile, options)
        const selection = selectBoard(ctx, parsed)
        const manifest = installGeappFile({ ctx, selection, env: createChildEnv(ctx, options.env), geappFile, stdout: options.stdout })
        options.stdout(`installed ${manifest.id} ${manifest.version || ''}`.trim())
        return 0
      }
      return buildCommand(ctx, withOptions(parsed, { geapp: true, install: true }, args), args, options)
    }
    case 'list':
      return devctlCommand(ctx, parsed, ['apps', 'list'], options)
    case 'remove':
    case 'uninstall': {
      const id = option(parsed, 'app', '') || args[0]
      if (!id) fail('gea app remove expects an app id.', ExitCode.usage)
      return devctlCommand(ctx, parsed, ['apps', 'uninstall', String(id)], options)
    }
    default:
      options.stdout(appUsage)
      return sub ? ExitCode.usage : 0
  }
}

function readJsonOption(ctx, parsed, name) {
  const file = option(parsed, name, '')
  if (!file) fail(`expected --${name} <file.json>.`, ExitCode.usage)
  try {
    return JSON.parse(readFileSync(path.resolve(ctx.cwd, String(file)), 'utf8'))
  } catch (error) {
    fail(`cannot read --${name} ${file}: ${error.message}`, ExitCode.usage)
  }
}

function signFile(ctx, parsed, geappFile, options) {
  const identity = readJsonOption(ctx, parsed, 'identity')
  const certificate = option(parsed, 'certificate', '') ? readJsonOption(ctx, parsed, 'certificate') : null
  try {
    writeFileSync(geappFile, signGeapp(readFileSync(geappFile), identity, certificate))
  } catch (error) {
    fail(`cannot sign ${path.basename(geappFile)}: ${error.message}`, ExitCode.usage)
  }
  options.stdout(`signed ${path.basename(geappFile)} as ${identity.developer}${certificate ? ' (certified)' : ' (no certificate: devices show it as unverified)'}`)
}

function builtPackage(ctx, parsed, args, options) {
  const id = String(option(parsed, 'app', '') || args[0] || '')
  const selection = selectBoard(ctx, parsed)
  return path.join(esp32BuildDir(ctx, selection, id, createChildEnv(ctx, options.env)), 'geapp', 'package', `${id}.geapp`)
}

async function remoteAppCommand(ctx, parsed, sub, args, host, options) {
  if (sub === 'list') {
    const body = await remoteList(host)
    const text = formatRemoteList(body)
    if (text) options.stdout(text)
    return 0
  }
  if (sub === 'remove' || sub === 'uninstall') {
    const id = option(parsed, 'app', '') || args[0]
    if (!id) fail('gea app remove expects an app id.', ExitCode.usage)
    await remoteRemove(host, String(id))
    options.stdout(`removed ${id}`)
    return 0
  }
  // install: a package given, or the app built first.
  const target = option(parsed, 'app', '') || args[0]
  if (!target) fail('gea app install expects an app id or a .geapp file.', ExitCode.usage)
  let geappFile
  if (/\.geapp$/i.test(String(target))) {
    geappFile = path.resolve(ctx.cwd, String(target))
  } else {
    const status = await buildCommand(ctx, withOptions(parsed, { geapp: true }, args), args, options)
    if (status) return status
    const selection = selectBoard(ctx, parsed)
    geappFile = path.join(esp32BuildDir(ctx, selection, String(target), createChildEnv(ctx, options.env)), 'geapp', 'package', `${target}.geapp`)
  }
  if (!existsSync(geappFile)) fail(`No package at ${geappFile}.`, ExitCode.usage)
  if (option(parsed, 'identity', '')) signFile(ctx, parsed, geappFile, options)
  options.stdout(`sending ${path.basename(geappFile)} to ${host}`)
  const result = await remoteInstall(host, geappFile, { volume: String(option(parsed, 'volume', '') || '') })
  options.stdout(`installed ${result.id} on ${result.volume}`)
  return 0
}
