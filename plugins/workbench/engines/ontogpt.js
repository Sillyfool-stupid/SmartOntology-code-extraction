import { existsSync } from 'node:fs'
import { pythonCommand } from './ontocast.js'

const interpreter = process.env.SMART_ONTOLOGY_ONTOGPT_PYTHON

export const ontogpt = {
  id: 'ontogpt', title: 'OntoGPT', capabilities: ['facts'],
  requiresModel: true,
  ready: () => Boolean(interpreter && existsSync(interpreter)),
  run: (request, signal, model) => pythonCommand({ ...request, mode: 'ontogpt' }, signal, interpreter, model),
}
