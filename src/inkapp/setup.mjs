// Install the external XTOS packaging tool only when explicitly requested.
import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const revision = '126ae023ac8a700a55ed5793ef633aea8beedb43'
const files = {
  'xtpack.py': '32ebfca28ec8465c6d457c8b67747e69c13a5ac82ca3078d653849ca374e6feb',
  'tools/vendor/xtapp.py': '2e87c7630fcb46aea0b4d9c0ba17d84bf3d3d5b62cb05ba0c0d2bb830736a06a',
  'tools/vendor/mksd.py': '8787787c61ec2f37202e845c6ca0bfab0dfc04a41da59bc4d395432786ab4e9e'
}
export const packer = path.join(os.homedir(), '.geastack', 'tools', 'xtpack', revision, 'xtpack.py')

export async function installPacker(stdout) {
  for (const [file, hash] of Object.entries(files)) {
    const response = await fetch(`https://raw.githubusercontent.com/omer-faruq-xteink/touch-licorice-apps/${revision}/${file}`)
    if (!response.ok) throw new Error(`Cannot fetch ${file}: ${response.status}`)
    const data = Buffer.from(await response.arrayBuffer())
    if (createHash('sha256').update(data).digest('hex') !== hash) throw new Error(`Unexpected contents of ${file}`)
    const dest = path.join(path.dirname(packer), file)
    await mkdir(path.dirname(dest), { recursive: true })
    await writeFile(dest, data)
  }
  stdout(`Installed ${packer}`)
  return 0
}
