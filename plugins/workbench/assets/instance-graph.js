const rdfType = '<http://www.w3.org/1999/02/22-rdf-syntax-ns#type>'
const owlIndividual = '<http://www.w3.org/2002/07/owl#NamedIndividual>'
const rdfsLabel = 'http://www.w3.org/2000/01/rdf-schema#label'
const escapes = { t: '\t', b: '\b', n: '\n', r: '\r', f: '\f', '"': '"', "'": "'", '\\': '\\' }
const unescape = value => value.replace(/\\(?:u([\da-fA-F]{4})|U([\da-fA-F]{8})|([tbnrf"'\\]))/g,
  (match, short, long, char) => {
    if (char) return escapes[char] ?? match
    const code = parseInt(short ?? long, 16)
    return code <= 0x10ffff ? String.fromCodePoint(code) : match
  })
const resource = term => term?.startsWith('<') ? unescape(term.slice(1, -1)) : term?.startsWith('_:') ? term : null
const tail = id => id?.split(/[#/:]/).filter(Boolean).at(-1) || id
const literal = term => {
  const match = /^("""|")([\s\S]*)\1(?:@([\w-]+)|\^\^<([^>]+)>)?$/.exec(term)
  return match ? { value: unescape(match[2]), language: match[3], datatype: match[4] } : { value: term }
}
const instanceKey = id => `instance:${id}`
const classKey = id => `class:${id}`

function instanceNavigation(instances) {
  const neighbors = new Map([...instances.values()].map(node => [node, new Set([
    ...node.statements.filter(item => item.kind === 'relation' && item.value !== node).map(item => item.value),
    ...node.incoming.map(item => item.value),
  ])]))
  const compare = (a, b) => neighbors.get(b).size - neighbors.get(a).size ||
    a.label.localeCompare(b.label, 'zh') || a.iri.localeCompare(b.iri)
  const seen = new Set()
  const roots = []
  for (const instance of instances.values()) {
    if (seen.has(instance)) continue
    const component = [instance]
    seen.add(instance)
    for (const node of component) for (const neighbor of neighbors.get(node)) {
      if (seen.has(neighbor)) continue
      seen.add(neighbor)
      component.push(neighbor)
    }
    const entries = component.filter(node => !node.incoming.length)
    if (!entries.length) entries.push(component.sort(compare)[0])
    for (const node of entries) roots.push({ node, size: component.length })
  }
  roots.sort((a, b) => b.size - a.size || compare(a.node, b.node))
  return { neighbors, compare, overview: roots.map(item => item.node) }
}

export function instanceModel(facts, schema) {
  const instances = new Map()
  const classes = new Map()
  const relations = []
  const element = (id, kinds) => schema.get(id)?.find(item => kinds.includes(item.kind))
  const getInstance = id => {
    if (!instances.has(id)) instances.set(id, { id: instanceKey(id), iri: id, kind: 'instance', shape: 'instance',
      label: tail(id), nameRank: 0, properties: [], types: new Set(), statements: [], incoming: [] })
    return instances.get(id)
  }
  function name(node, label, rank) {
    if (label?.trim() && rank > node.nameRank) { node.label = label.trim(); node.nameRank = rank }
  }
  facts.forEach((fact, index) => {
    if (fact.decision?.kind === 'rejected') return
    const [subjectTerm, predicateTerm, objectTerm] = fact.decision?.row ?? fact.row
    const subject = resource(subjectTerm), predicate = resource(predicateTerm), object = resource(objectTerm)
    if (!subject || !predicate || (predicateTerm === rdfType && objectTerm === owlIndividual)) return
    const node = getInstance(subject)
    if (subjectTerm === fact.row[0]) name(node, fact.subjectLabel, 1)
    const status = fact.decision?.kind ?? 'candidate'
    let statement
    if (predicateTerm === rdfType && object) {
      const declared = element(object, ['class'])
      if (!classes.has(object)) classes.set(object, { id: classKey(object), iri: object, kind: 'class',
        shape: 'circle', label: declared?.label || tail(object), definition: declared?.definition,
        properties: [], reference: !declared })
      node.types.add(object)
      statement = { kind: 'type', label: '所属类', value: classes.get(object), status, index }
    } else {
      const declared = element(predicate, ['relation', 'field'])
      const label = declared?.label || tail(predicate)
      if (object) {
        const target = getInstance(object)
        if (objectTerm === fact.row[2]) name(target, fact.objectLabel, 1)
        statement = { kind: 'relation', label, value: target, status, index }
        if (target !== node) target.incoming.push({ ...statement, value: node })
        relations.push({ from: node.id, to: target.id, label, kind: 'fact-relation', status })
      } else {
        const value = literal(objectTerm)
        if (predicate === rdfsLabel) name(node, value.value, 2)
        statement = { kind: 'property', label, value, status, index }
        if (predicate !== rdfsLabel) node.properties.push(`${label} = ${value.value.replace(/\s+/g, ' ')}`)
      }
    }
    node.statements.push(statement)
  })
  return { instances, classes, relations, ...instanceNavigation(instances) }
}

export function projectInstances(model, schemaGraph, type, search, combined, limit, center) {
  const edges = []
  const needle = search.trim().toLocaleLowerCase()
  const matching = center ? [center, ...[...model.neighbors.get(center)].sort(model.compare)]
    : type || needle ? [...model.instances.values()].filter(item => (!type || item.types.has(type)) &&
      (!needle || [item.label, item.iri].some(value => value.toLocaleLowerCase().includes(needle))))
    : model.overview
  const shown = matching.slice(0, limit)
  const visible = new Set(shown.map(item => item.id))
  const classes = new Map(shown.map(item => [item.id, item]))
  if (combined) for (const item of shown) {
    const included = new Set()
    for (const { kind, value, status } of item.statements) {
      if (kind !== 'type' || included.has(value.iri)) continue
      if (!classes.has(value.id) && classes.size >= 250) continue
      classes.set(value.id, value)
      included.add(value.iri)
      edges.push({ from: item.id, to: value.id, kind: 'instance-of', label: 'rdf:type', status })
    }
  }
  edges.push(...model.relations.filter(({ from, to }) => visible.has(from) && visible.has(to) &&
    (!center || from === center.id || to === center.id)))
  if (combined) for (const edge of schemaGraph.edges) {
    const from = classKey(edge.from), to = classKey(edge.to)
    if (classes.has(from) && classes.has(to)) edges.push({ ...edge, from, to,
      kind: edge.kind === 'subclass' ? 'subclass' : 'schema-relation' })
  }
  return { classes, edges, matching: matching.length, visible: shown.length }
}
