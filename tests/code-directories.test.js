import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { browseDirectories, repositoryPath } from '../plugins/code-extraction/directories.js'

test('directory browser lists folders, handles empty and missing paths and rejects relative paths',async t=>{
  const root=await mkdtemp(join(tmpdir(),'code-directory-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  await mkdir(join(root,'项目'));await writeFile(join(root,'README.md'),'text')
  const result=await browseDirectories(root)
  assert.deepEqual(result.directories,[{name:'项目',path:join(root,'项目')}])
  assert.equal((await browseDirectories(join(root,'项目'))).directories.length,0)
  await assert.rejects(browseDirectories(join(root,'missing')),/不存在/)
  await assert.rejects(browseDirectories('relative'),/绝对/)
})

test('Docker host path mapping requires a matching mount and rejects traversal',t=>{
  const keys=['SMART_ONTOLOGY_HOST_REPOSITORIES_PATH','SMART_ONTOLOGY_REPOSITORIES_MOUNT']
  const previous=keys.map(key=>process.env[key])
  t.after(()=>keys.forEach((key,i)=>{if(previous[i]===undefined)delete process.env[key];else process.env[key]=previous[i]}))
  process.env[keys[0]]='D:/repos';process.env[keys[1]]=join(tmpdir(),'mounted-repos')
  assert.equal(repositoryPath('D:\\repos\\项目'),join(process.env[keys[1]],'项目'))
  assert.equal(repositoryPath('D:\\repos-other\\项目'),'D:\\repos-other\\项目')
  assert.throws(()=>repositoryPath('D:/repos/../outside'),/超出/)
})
