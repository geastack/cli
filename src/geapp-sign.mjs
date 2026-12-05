// SPDX-License-Identifier: Apache-2.0
// Signing GeaOS packages: the developer side of what a device checks in
// @geastack/geaos src/geaos_trust.cpp. Ed25519 throughout.
//
// An identity file (kept secret) holds a developer id and the 32-byte private
// seed. A certificate is Gea Stack's signature over the developer id, their
// public key and an expiry date: a developer sends their public half
// (<id>.public.json) and gets the certificate back. Issuing certificates and
// revocation lists needs Gea Stack's keys, so it is not part of this CLI. A
// signed package carries signature.json:
//
//   {"developer","key","signature","certificate":{"expires","signature"}}
//
// A certificate issued by an intermediate also names it, so a device can
// check the chain back to the root:
//
//   "certificate":{"expires","signature","issuer":{"name","key","expires","signature"}}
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
  if (certificate) {
    signature.certificate = { expires: certificate.expires, signature: certificate.signature }
    if (certificate.issuer) signature.certificate.issuer = certificate.issuer
  }
  return writeGeapp([...entries.map(({ name, data }) => [name, data]), [SIGNATURE_ENTRY, JSON.stringify(signature)]])
}
