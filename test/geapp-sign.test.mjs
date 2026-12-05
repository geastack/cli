import test from 'node:test'
import assert from 'node:assert/strict'
import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto'

import { readGeapp, writeGeapp } from '../src/geapp-package.mjs'
import { createIdentity, publicIdentity, publicIdentityPath, signGeapp, signingMessage } from '../src/geapp-sign.mjs'

const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')
const PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex')
const publicKey = (base64) => createPublicKey({ key: Buffer.concat([SPKI_PREFIX, Buffer.from(base64, 'base64')]), format: 'der', type: 'spki' })

// Certificates are issued outside this CLI (Gea Stack's certificate authority); the tests only need the
// shape a developer receives, signed the way the device checks it.
const certificateMessage = (developer, key, expires) => `gea-developer-v1\n${developer}\n${key}\n${expires}\n`
const certify = (issuer, developer, key, expires) => ({
  developer,
  key,
  expires,
  signature: sign(
    null,
    Buffer.from(certificateMessage(developer, key, expires)),
    createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, Buffer.from(issuer.seed, 'base64')]), format: 'der', type: 'pkcs8' })
  ).toString('base64')
})

const sample = () =>
  writeGeapp([
    ['manifest.json', '{"id":"demo","name":"Demo","version":"1.0.0","abi":"a"}'],
    ['program/esp32-xtensa-s3', Buffer.from([1, 2, 3, 4])],
    ['assets/b.bin', 'B'],
    ['assets/a.bin', 'A']
  ])

const signatureOf = (buffer) => JSON.parse(readGeapp(buffer).find((e) => e.name === 'signature.json').data)

test('a signed package carries a signature over every other entry, sorted by name', () => {
  const developer = createIdentity('acme')
  const root = createIdentity('root')
  const certificate = certify(root, 'acme', developer.key, 4102444800)
  const signed = signGeapp(sample(), developer, certificate)
  const entries = readGeapp(signed)
  const signature = signatureOf(signed)
  assert.equal(signature.developer, 'acme')
  const message = signingMessage(entries)
  assert.match(message, /^gea-package-v1\nassets\/a\.bin\t1\t[0-9a-f]{128}\nassets\/b\.bin\t1\t/)
  assert.ok(!message.includes('signature.json'))
  assert.ok(verify(null, Buffer.from(message), publicKey(developer.key), Buffer.from(signature.signature, 'base64')))
  assert.deepEqual(signature.certificate, { expires: 4102444800, signature: certificate.signature })
})

test('signing again replaces the old signature', () => {
  const first = createIdentity('acme')
  const second = createIdentity('other')
  const entries = readGeapp(signGeapp(signGeapp(sample(), first), second))
  const signatures = entries.filter((e) => e.name === 'signature.json')
  assert.equal(signatures.length, 1)
  assert.equal(JSON.parse(signatures[0].data).developer, 'other')
})

test('a certificate for another key is refused', () => {
  const developer = createIdentity('acme')
  const certificate = certify(createIdentity('root'), 'acme', createIdentity('acme').key, 4102444800)
  assert.throws(() => signGeapp(sample(), developer, certificate), /certificate is for/)
})

test('a certificate from an intermediate carries the intermediate into the package', () => {
  const developer = createIdentity('geastack')
  const ca = createIdentity('gea-stack-developers')
  const issuer = { name: 'gea-stack-developers', key: ca.key, expires: 4102444800, signature: 'c2lnbmVkLWJ5LXRoZS1yb290' }
  const certificate = { ...certify(ca, 'geastack', developer.key, 4102444800), issuer }
  assert.deepEqual(signatureOf(signGeapp(sample(), developer, certificate)).certificate.issuer, issuer)
})

test('developer ids are validated, and only the public half is sent for a certificate', () => {
  assert.throws(() => createIdentity('Bad Name'), /developer ids/)
  const developer = createIdentity('acme')
  assert.deepEqual(Object.keys(publicIdentity(developer)).sort(), ['developer', 'key'])
  assert.equal(publicIdentityPath('keys/acme.json'), 'keys/acme.public.json')
  assert.equal(publicIdentityPath('acme'), 'acme.public.json')
})
