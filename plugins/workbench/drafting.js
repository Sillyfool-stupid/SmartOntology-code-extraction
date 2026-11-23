import { pythonCommand } from './engines/ontocast.js'
import { CaseError } from './store.js'

export async function draftingInput(runs, value, snapshot, signal, focus = '') {
  if (!snapshot?.materials.length) throw new CaseError('请先确认本轮业务问题和材料', 409)
  const questions = value.questionVersions.find(item => item.id === snapshot.question)?.text ?? ''
  const excerpts = await pythonCommand({ mode: 'drafting-excerpts', materials: runs.materialInputs(value, snapshot), focus, questions }, signal)
  return { excerpts, questions }
}

export function citedSources(ids, excerpts) {
  if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string')) throw new CaseError('请选择原文出处')
  return [...new Set(ids)].map(id => {
    const excerpt = Object.hasOwn(excerpts, id) && excerpts[id]
    if (!excerpt) throw new CaseError('原文出处须来自本轮提供的片段', 422)
    return { id, ...excerpt }
  })
}
