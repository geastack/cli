// SPDX-License-Identifier: Apache-2.0
// Signing GeaOS packages: the developer side of what a device checks in
// core/packages/geaos/geaos_trust.cpp. Ed25519 throughout.
//
// An identity file (kept secret) holds a developer id and the 32-byte private
// seed. A certificate is a root's signature over the developer id, their
// public key and an expiry date; the developer program issues it and anyone
// may see it. A signed package carries signature.json:
//
//   {"developer","key","signature","certificate":{"expires","signature"}}
//
// A revocation list is a root's signature over the developer ids and keys it
// no longer vouches for, as of a date; devices take only a newer one:
//
//   {"issued","revoked":[...],"signature"}
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto'

import { readGeapp, writeGeapp } from './geapp-package.mjs'

export const SIGNATURE_ENTRY = 'signature.json'
const PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex')

function privateKeyFromSeed(seed) {
  if (seed.length !== 32) throw new Error('an Ed25519 private seed is 32 bytes')
  return createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, seed]), format: 'der', type: 'pkcs8' })
}

export function publicKeyFromSeed(seed) {
  return createPublicKey(privateKeyFromSeed(seed)).export({ format: 'der', type: 'spki' }).subarray(-32)
}

const DEVELOPER_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/

function checkDeveloperId(developer) {
  if (typeof developer !== 'string' || !DEVELOPER_ID.test(developer)) throw new Error(`developer ids are lowercase letters, digits, ".", "_" and "-": ${developer}`)
}

function checkPublicKey(key) {
  if (typeof key !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(key)) throw new Error(`not a base64 Ed25519 public key: ${key}`)
}

// A new identity: { developer, key (public, base64), seed (private, base64) }.
export function createIdentity(developer) {
  checkDeveloperId(developer)
  const { privateKey } = generateKeyPairSync('ed25519')
  const seed = privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32)
  return { developer, key: publicKeyFromSeed(seed).toString('base64'), seed: seed.toString('base64') }
}

export function signingMessage(entries) {
  const lines = entries
    .filter(({ name }) => name !== SIGNATURE_ENTRY)
    .map(({ name, data }) => [name, data.length, createHash('sha512').update(data).digest('hex')])
    .sort((a, b) => Buffer.compare(Buffer.from(a[0]), Buffer.from(b[0])))  // byte order, as the device sorts
  return `gea-package-v1\n${lines.map(([name, size, digest]) => `${name}\t${size}\t${digest}\n`).join('')}`
}

export function certificateMessage(developer, key, expires) {
  return `gea-developer-v1\n${developer}\n${key}\n${expires}\n`
}

function signText(seed, text) {
  return sign(null, Buffer.from(text), privateKeyFromSeed(seed)).toString('base64')
}

// The half of an identity a developer sends to be certified: { developer, key }.
export function publicIdentity(identity) {
  return { developer: identity.developer, key: identity.key }
}

// Where keygen writes that half: acme.json -> acme.public.json.
export function publicIdentityPath(identityPath) {
  return /\.json$/i.test(identityPath) ? identityPath.replace(/\.json$/i, '.public.json') : `${identityPath}.public.json`
}

// What a root certifies, from a developer's public identity file. A file with
// the private seed is refused: it must never leave the developer.
export function certificateSubject(value) {
  if (!value || typeof value !== 'object') throw new Error('expected { developer, key }')
  if ('seed' in value) throw new Error('this is a private identity (it holds the seed); certify the developer\'s .public.json, and have them keep the identity')
  checkDeveloperId(value.developer)
  checkPublicKey(value.key)
  return { developer: value.developer, key: value.key }
}

// A root vouches for a developer's public key until `expires` (unix seconds).
export function issueCertificate(rootIdentity, developer, key, expires) {
  checkDeveloperId(developer)
  checkPublicKey(key)
  const seconds = Math.floor(Number(expires))
  if (!Number.isFinite(seconds) || seconds <= 0) throw new Error('a certificate needs an expiry date')
  return { developer, key, expires: seconds, signature: signText(Buffer.from(rootIdentity.seed, 'base64'), certificateMessage(developer, key, seconds)) }
}

// Returns the package bytes with signature.json (re)written.
export function signGeapp(buffer, identity, certificate = null) {
  if (certificate && (certificate.developer !== identity.developer || certificate.key !== identity.key)) {
    throw new Error(`the certificate is for ${certificate.developer}'s key ${certificate.key}, not ${identity.developer}'s`)
  }
  const entries = readGeapp(buffer).filter(({ name }) => name !== SIGNATURE_ENTRY)
  const signature = {
    developer: identity.developer,
    key: identity.key,
    signature: signText(Buffer.from(identity.seed, 'base64'), signingMessage(entries))
  }
  if (certificate) signature.certificate = { expires: certificate.expires, signature: certificate.signature }
  return writeGeapp([...entries.map(({ name, data }) => [name, data]), [SIGNATURE_ENTRY, JSON.stringify(signature)]])
}

// Byte order, as the device sorts (std::sort on std::string).
export function revocationMessage(issued, revoked) {
  const sorted = [...revoked].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
  return `gea-revocations-v1\n${issued}\n${sorted.map((entry) => `${entry}\n`).join('')}`
}

// A root's revocation list: developer ids and base64 keys, as of `issued`
// (unix seconds, now by default).
export function signRevocations(rootIdentity, revoked, issued = Math.floor(Date.now() / 1000)) {
  const seconds = Math.floor(Number(issued))
  if (!Number.isFinite(seconds) || seconds <= 0) throw new Error('a revocation list needs an issue date')
  for (const entry of revoked) {
    if (typeof entry !== 'string' || !entry || /[,\n]/.test(entry)) throw new Error(`not a developer id or key: ${JSON.stringify(entry)}`)
  }
  const list = [...new Set(revoked)]
  return { issued: seconds, revoked: list, signature: signText(Buffer.from(rootIdentity.seed, 'base64'), revocationMessage(seconds, list)) }
}
