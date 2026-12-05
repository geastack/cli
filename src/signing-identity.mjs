// SPDX-License-Identifier: Apache-2.0
// Where signing identities live, and which one `gea build --geapp` signs with.
//
// An identity (geapp-sign.mjs createIdentity) holds a private seed, so it can
// be kept in the macOS keychain instead of a file: `keychain:<id>` names a
// generic password item, service "Gea Stack signing", account <id>, whose
// secret is the identity JSON in base64. Everywhere an identity path is taken
// (--identity) a keychain reference works too.
//
// ~/.geastack/signing.json says what every GeaOS build signs with, so each
// package comes out signed without flags:
//
//   {"identity":"keychain:geastack","certificate":"~/.geastack/signing/geastack.cert.json"}
//
// GEA_SIGNING_IDENTITY / GEA_SIGNING_CERTIFICATE override it; GEA_SIGN=0
// builds unsigned packages.
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const KEYCHAIN_SERVICE = 'Gea Stack signing'
const KEYCHAIN_PREFIX = 'keychain:'
const ACCOUNT = /^[a-z0-9][a-z0-9._-]{0,63}$/

export function isKeychainReference(value) {
  return typeof value === 'string' && value.startsWith(KEYCHAIN_PREFIX)
}

function keychainAccount(reference) {
  const account = reference.slice(KEYCHAIN_PREFIX.length)
  if (!ACCOUNT.test(account)) throw new Error(`not a keychain identity: ${reference} (expected keychain:<developer id>)`)
  return account
}

function requireKeychain() {
  if (process.platform !== 'darwin') throw new Error('keychain: identities need macOS; keep the identity in a file (mode 600) elsewhere')
}

// Stores `identity` as keychain:<identity.developer>, replacing an item of the
// same name only when `replace` is set. The secret goes to `security` on
// stdin, never on a command line another process could read.
export function storeKeychainIdentity(identity, { label, comment = '', replace = false } = {}) {
  requireKeychain()
  const account = identity.developer
  if (!ACCOUNT.test(account)) throw new Error(`not a developer id: ${account}`)
  const exists = spawnSync('security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', account], { encoding: 'utf8' }).status === 0
  if (exists && !replace) throw new Error(`the keychain already holds keychain:${account}; an identity is never overwritten`)
  const secret = Buffer.from(JSON.stringify(identity)).toString('base64')
  const quote = (text) => `"${String(text).replace(/["\\]/g, '')}"`
  const command = ['add-generic-password', '-U', '-s', quote(KEYCHAIN_SERVICE), '-a', account, '-l', quote(label || `${KEYCHAIN_SERVICE}: ${account}`)]
  if (comment) command.push('-j', quote(comment))
  command.push('-w', secret)
  const result = spawnSync('security', ['-i'], { input: `${command.join(' ')}\n`, encoding: 'utf8' })
  if (result.status !== 0 || /error/i.test(result.stderr || '')) throw new Error(`security could not store keychain:${account}: ${(result.stderr || '').trim()}`)
  return `${KEYCHAIN_PREFIX}${account}`
}

export function readKeychainIdentity(reference) {
  requireKeychain()
  const account = keychainAccount(reference)
  const result = spawnSync('security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', account, '-w'], { encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`the keychain holds no ${reference} (service "${KEYCHAIN_SERVICE}", account ${account})`)
  const identity = JSON.parse(Buffer.from(result.stdout.trim(), 'base64').toString('utf8'))
  if (identity.developer !== account || typeof identity.seed !== 'string') throw new Error(`${reference} is not a signing identity`)
  return identity
}

function expandHome(file) {
  return file.startsWith('~/') ? path.join(os.homedir(), file.slice(2)) : file
}

// An identity from a keychain reference or a JSON file.
export function readIdentity(reference, cwd = process.cwd()) {
  if (isKeychainReference(reference)) return readKeychainIdentity(reference)
  return JSON.parse(readFileSync(path.resolve(cwd, expandHome(String(reference))), 'utf8'))
}

export function readJsonFile(file, cwd = process.cwd()) {
  return JSON.parse(readFileSync(path.resolve(cwd, expandHome(String(file))), 'utf8'))
}

export function geastackHome(env = process.env) {
  return env.GEASTACK_HOME || path.join(os.homedir(), '.geastack')
}

export function signingConfigPath(env = process.env) {
  return path.join(geastackHome(env), 'signing.json')
}

// What a GeaOS build signs with: { identity, certificate } (references, not
// yet read), or null to build unsigned.
export function defaultSigning(env = process.env) {
  if (env.GEA_SIGN === '0') return null
  if (env.GEA_SIGNING_IDENTITY) return { identity: env.GEA_SIGNING_IDENTITY, certificate: env.GEA_SIGNING_CERTIFICATE || '' }
  const file = signingConfigPath(env)
  if (!existsSync(file)) return null
  const config = JSON.parse(readFileSync(file, 'utf8'))
  if (!config.identity) return null
  return { identity: String(config.identity), certificate: config.certificate ? String(config.certificate) : '' }
}
