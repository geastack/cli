import test from 'node:test'
import assert from 'node:assert/strict'
import { createPublicKey, verify } from 'node:crypto'

import { readGeapp, writeGeapp } from '../src/geapp-package.mjs'
import { certificateMessage, certificateSubject, createIdentity, issueCertificate, publicIdentity, publicIdentityPath, revocationMessage, signGeapp, signingMessage, signRevocations } from '../src/geapp-sign.mjs'

const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')
const publicKey = (base64) => createPublicKey({ key: Buffer.concat([SPKI_PREFIX, Buffer.from(base64, 'base64')]), format: 'der', type: 'spki' })

const sample = () => writeGeapp([
  ['manifest.json', '{"id":"demo","name":"Demo","version":"1.0.0","abi":"a"}'],
  ['program/esp32-xtensa-s3', Buffer.from([1, 2, 3, 4])],
  ['assets/b.bin', 'B'],
  ['assets/a.bin', 'A']
])

test('a signed package carries a signature over every other entry, sorted by name', () => {
  const developer = createIdentity('acme')
  const root = createIdentity('root')
  const certificate = issueCertificate(root, 'acme', developer.key, 4102444800)
  const entries = readGeapp(signGeapp(sample(), developer, certificate))
  const signature = JSON.parse(entries.find((e) => e.name === 'signature.json').data)
  assert.equal(signature.developer, 'acme')
  const message = signingMessage(entries)
  assert.match(message, /^gea-package-v1\nassets\/a\.bin\t1\t[0-9a-f]{128}\nassets\/b\.bin\t1\t/)
  assert.ok(!message.includes('signature.json'))
  assert.ok(verify(null, Buffer.from(message), publicKey(developer.key), Buffer.from(signature.signature, 'base64')))
  assert.ok(verify(null, Buffer.from(certificateMessage('acme', developer.key, 4102444800)), publicKey(root.key), Buffer.from(signature.certificate.signature, 'base64')))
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
  const certificate = issueCertificate(createIdentity('root'), 'acme', createIdentity('acme').key, 4102444800)
  assert.throws(() => signGeapp(sample(), developer, certificate), /certificate is for/)
})

test('developer ids are validated', () => {
  assert.throws(() => createIdentity('Bad Name'), /developer ids/)
})

test('a revocation list is a root signature over its sorted entries and issue date', () => {
  const root = createIdentity('root')
  const list = signRevocations(root, ['zed', 'acme', 'acme', 'Bkey='], 1800000000)
  assert.deepEqual(list.revoked, ['zed', 'acme', 'Bkey='])
  assert.equal(revocationMessage(1800000000, list.revoked), 'gea-revocations-v1\n1800000000\nBkey=\nacme\nzed\n')
  assert.ok(verify(null, Buffer.from(revocationMessage(list.issued, list.revoked)), publicKey(root.key), Buffer.from(list.signature, 'base64')))
  assert.throws(() => signRevocations(root, ['a,b']), /not a developer id or key/)
  assert.throws(() => signRevocations(root, ['acme'], 0), /issue date/)
})

test('certification takes only the public half of an identity', () => {
  const developer = createIdentity('acme')
  const half = publicIdentity(developer)
  assert.deepEqual(Object.keys(half).sort(), ['developer', 'key'])
  assert.deepEqual(certificateSubject(half), half)
  assert.throws(() => certificateSubject(developer), /private identity/)
  assert.throws(() => certificateSubject({ developer: 'acme', key: 'short' }), /public key/)
  assert.throws(() => certificateSubject({ developer: 'Bad Name', key: developer.key }), /developer ids/)
  assert.throws(() => issueCertificate(createIdentity('root'), 'acme', 'not-a-key', 4102444800), /public key/)
  assert.equal(publicIdentityPath('keys/acme.json'), 'keys/acme.public.json')
  assert.equal(publicIdentityPath('acme'), 'acme.public.json')
})
