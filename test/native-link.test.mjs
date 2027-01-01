import { spawnSync } from 'node:child_process'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { resolveNativeLink } from '../src/native-link.mjs'
import { normalizeApp, validateApp, appSummary } from '../src/manifest.mjs'
// Windows creates a symbolic link only with Developer Mode or elevation; a junction needs neither, and lstat reports it as a symbolic link too.
test('target archives resolve once inside app and frameworks remain typed names',t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'gea-link-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));fs.writeFileSync(path.join(root,'index.tsx'),'');fs.mkdirSync(path.join(root,'build space'));fs.writeFileSync(path.join(root,'build space/engine.a'),'!<arch>\n')
 const config={nativeLibraries:['build space/engine.a','build space/engine.a'],frameworks:['AudioToolbox','AudioToolbox']};const app=normalizeApp(root,{name:'fixture',gea:{targets:{macos:config}}});assert.deepEqual(validateApp(app),[]);assert.deepEqual(appSummary({projectRoot:root},app).nativeLink.macos,{nativeLibraries:[path.join(fs.realpathSync(root),'build space/engine.a')],frameworks:['AudioToolbox'],nativeIncludeDirectories:[],nativeSystemLibraries:[]})
 for(const bad of ['../engine.a','/tmp/engine.a','-Wl,evil','build space/engine.a\nother'])assert.throws(()=>resolveNativeLink(root,'macos',{nativeLibraries:[bad]}))
 for(const bad of ['-framework Evil','Cocoa;evil','../Cocoa'])assert.throws(()=>resolveNativeLink(root,'macos',{frameworks:[bad]}))
 assert.throws(()=>resolveNativeLink(root,'raspberry-pi-os',config),/only by macos/);assert.throws(()=>resolveNativeLink(root,'macos',{nativeLibraries:'engine.a'}),/array/)
 if(process.platform==='win32'){const outside=fs.mkdtempSync(path.join(os.tmpdir(),'gea-link-outside-'));t.after(()=>fs.rmSync(outside,{recursive:true,force:true}));fs.symlinkSync(outside,path.join(root,'outside'),'junction')}else fs.symlinkSync('/tmp',path.join(root,'outside'));assert.throws(()=>resolveNativeLink(root,'macos',{nativeLibraries:['outside/missing.a']}));assert.deepEqual(resolveNativeLink(root,'macos'),{nativeLibraries:[],frameworks:[],nativeIncludeDirectories:[],nativeSystemLibraries:[]})
})
test('enabled default target exposes empty native link record',t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'gea-link-default-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));const app=normalizeApp(root,{name:'default',gea:{targets:{macos:true,'raspberry-pi-os':true}}});assert.deepEqual(appSummary({projectRoot:root},app).nativeLink,{macos:{nativeLibraries:[],frameworks:[],nativeIncludeDirectories:[],nativeSystemLibraries:[]},'raspberry-pi-os':{nativeLibraries:[],frameworks:[],nativeIncludeDirectories:[],nativeSystemLibraries:[]}})
})
test('actual target extraction preserves spaced archive arguments and framework pairs',t=>{
 const sdk=path.resolve(import.meta.dirname,'../..');const root=fs.mkdtempSync(path.join(os.tmpdir(),'gea-link-forward-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));const library=path.join(root,'space engine.a');fs.writeFileSync(library,'!<arch>\n');const record={nativeLibraries:[library],frameworks:['AudioToolbox']};const summary={nativeLink:{macos:record,'raspberry-pi-os':{...record,frameworks:[]}}};const cli=path.join(root,'cli.cjs');fs.writeFileSync(cli,`console.log(${JSON.stringify(JSON.stringify(summary))})`)
 const scripts=[['apple/packages/geastack-apple/targets/macos/build-macos.sh','APP_LINK_JSON=', '\nnode "$GEA_CLI" apps sync-native-resources', 'macos'],['linux/targets/raspberry-pi-os/build-raspberry-pi-os.sh','APP_LINK_RECORD=', '\nnode "$GEA_CLI" apps sync-native-resources', 'raspberry-pi-os']]
 for(const [file,start,end,target] of scripts){const text=fs.readFileSync(path.join(sdk,file),'utf8');const block=text.slice(text.indexOf(start),text.indexOf(end,text.indexOf(start)));assert(block.length>0);const script=path.join(root,target+'.sh');fs.writeFileSync(script,'set -euo pipefail\nGEA_CLI='+JSON.stringify(cli)+'\nAPP_ID=fixture\nAPP_META='+"'"+JSON.stringify(summary)+"'"+'\nTHREE_METAL_DIR=""\nWEBGPU_LIB=""\nLINK_FRAMEWORKS=()\n'+block+'\nprintf "%s\\0" "${APP_NATIVE_LIBRARIES[@]}" "${LINK_FRAMEWORKS[@]}"\n');const result=spawnSync('bash',[script],{encoding:'utf8'});assert.equal(result.status,0,result.stderr);assert.deepEqual(result.stdout.split('\0').filter(Boolean),target==='macos'?[library,'-framework','AudioToolbox']:[library]);assert.match(text,/APP_NATIVE_LIBRARIES/)}
})
// Only the two read loops that forward the record: what follows them in the script (HTTP prerender setup) needs the full build environment.
test('Linux declared include directories and system library identifiers refuse escaped/shell options',t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'gea-link-system-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));fs.mkdirSync(path.join(root,'headers space'));const config={nativeIncludeDirectories:['headers space'],nativeSystemLibraries:['gio-2.0','glib-2.0']};assert.deepEqual(resolveNativeLink(root,'raspberry-pi-os',config),{nativeLibraries:[],frameworks:[],nativeIncludeDirectories:[path.join(fs.realpathSync(root),'headers space')],nativeSystemLibraries:['gio-2.0','glib-2.0']});for(const value of ['../outside','/usr/include','headers\nspace'])assert.throws(()=>resolveNativeLink(root,'raspberry-pi-os',{nativeIncludeDirectories:[value]}));for(const value of ['-Wl,evil','gio;evil','gio -pthread','/tmp/lib'])assert.throws(()=>resolveNativeLink(root,'raspberry-pi-os',{nativeSystemLibraries:[value]}));assert.throws(()=>resolveNativeLink(root,'macos',config),/only by/)
 const text=fs.readFileSync(path.resolve(import.meta.dirname,'../../linux/targets/raspberry-pi-os/build-raspberry-pi-os.sh'),'utf8'),start=text.indexOf('while IFS= read -r directory;'),end=text.indexOf('\n',text.indexOf('while IFS= read -r library;',start)),block=text.slice(start,end);assert(start>=0&&end>start);const script=path.join(root,'forward.sh');fs.writeFileSync(script,'set -euo pipefail\nINCLUDES=()\nAPP_LIBS=()\nAPP_LINK_RECORD='+"'"+JSON.stringify(config)+"'"+'\n'+block+'\nprintf "%s\\0" "${INCLUDES[@]}" "${APP_LIBS[@]}"\n');const run=spawnSync('bash',[script],{encoding:'utf8'});assert.equal(run.status,0,run.stderr);assert.deepEqual(run.stdout.split('\0').filter(Boolean),['-Iheaders space','-lgio-2.0','-lglib-2.0'])
})

test('Apple targets link SDK libraries by name', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gea-link-apple-system-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  for (const target of ['macos', 'ios', 'tvos']) assert.deepEqual(resolveNativeLink(root, target, { nativeSystemLibraries: ['z', 'z'] }).nativeSystemLibraries, ['z'])
  for (const value of ['-Wl,evil', 'z;evil', '/usr/lib/libz.tbd']) assert.throws(() => resolveNativeLink(root, 'tvos', { nativeSystemLibraries: [value] }))
})
