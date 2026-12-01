import { createHash } from 'node:crypto'

const base='urn:code-ontology:concept:'
const directTypes=new Set(['module','entity','relation','attribute'])
const digest=value=>createHash('sha256').update(value).digest('hex').slice(0,16)
const cleanName=value=>{
  const text=String(value??'').trim()
  if(!text||text.length>160||text.split(/\s+/).length>12)return ''
  return text.replace(/[^A-Za-z0-9 _-]/g,' ').replace(/\s+/g,' ').trim()
}
const pascal=value=>{
  const words=cleanName(value).split(/[^A-Za-z0-9]+/).filter(Boolean)
  const result=words.map(word=>word[0].toUpperCase()+word.slice(1)).join('')
  return /^[A-Za-z]/.test(result)?result:`Candidate${result||digest(String(value))}`
}
const normalized=value=>cleanName(value).toLowerCase().replace(/[^a-z0-9]+/g,'')
const relationType=fact=>{
  const text=`${fact.predicate??''} ${fact.statement??''}`.toLowerCase()
  if(/source|derived|origin/.test(text))return 'sourcedFrom'
  if(/contain/.test(text))return 'contains'
  if(/belong|part of/.test(text))return 'belongsTo'
  if(/reference|foreign key/.test(text))return 'references'
  if(/use|consume|require/.test(text))return 'uses'
  if(/has|own|aggregate|equipped/.test(text))return 'has'
  return 'relatedTo'
}
const relevance=fact=>fact.ontologyRelevance??(directTypes.has(fact.type)?'medium':'low')
const eligible=fact=>relevance(fact)==='high'||(directTypes.has(fact.type)&&relevance(fact)==='medium')
const turtle=value=>`"${String(value??'').replaceAll('\\','\\\\').replaceAll('"','\\"').replaceAll('\n','\\n').replaceAll('\r','\\r')}"`

export function renderCandidateTurtle(items){
  const lines=['@prefix owl: <http://www.w3.org/2002/07/owl#> .','@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .','@prefix wb: <urn:workbench:annotation:> .','']
  const types={class:'owl:Class',relation:'owl:ObjectProperty',field:'owl:DatatypeProperty'}
  for(const item of items){
    const predicates=[['a',types[item.kind]],['rdfs:label',turtle(item.label)],['rdfs:comment',turtle(item.definition)],['wb:module',turtle(item.module??'unclassified')]]
    if(item.sourceName)predicates.push(['wb:sourceName',turtle(item.sourceName)])
    if(item.relationType)predicates.push(['wb:relationType',turtle(item.relationType)])
    if(item.sourceType)predicates.push(['wb:sourceType',turtle(item.sourceType)])
    if(item.verificationStatus)predicates.push(['wb:verificationStatus',turtle(item.verificationStatus)])
    if(item.confidence)predicates.push(['wb:confidence',turtle(item.confidence)])
    for(const evidence of item.evidence??[])predicates.push(['wb:evidence',turtle(evidence)])
    if(item.parent)predicates.push(['rdfs:subClassOf',`<${item.parent}>`])
    if(item.domain)predicates.push(['rdfs:domain',`<${item.domain}>`])
    if(item.range)predicates.push(['rdfs:range',item.range.startsWith('http:')?`<${item.range}>`:`<${item.range}>`])
    lines.push(`<${item.id}> ${predicates.map(([predicate,value])=>`${predicate} ${value}`).join(' ;\n    ')} .`,'')
  }
  return lines.join('\n')
}

export function buildDocumentCandidates(facts){
  const classes=new Map(),items=[]
  const addClass=(name,fact)=>{
    const label=cleanName(name)
    if(!label)return null
    const id=base+pascal(label),key=normalized(label)
    const old=classes.get(key)
    if(old){old.evidence=[...new Set([...old.evidence,...fact.evidence])];return old}
    const item={id,kind:'class',label,definition:fact.statement,module:'unclassified',sourceName:label,sourceType:'document',verificationStatus:'unverified',confidence:fact.confidence??'medium',evidence:[...fact.evidence]}
    classes.set(key,item);items.push(item);return item
  }
  for(const fact of facts){
    if(!eligible(fact))continue
    if(fact.type==='entity'||fact.type==='module')addClass(fact.subject||fact.object,fact)
    else if(fact.type==='relation'){
      const domain=addClass(fact.subject,fact),range=addClass(fact.object,fact)
      if(!domain||!range)continue
      const type=relationType(fact),id=base+`${pascal(domain.label)}${type[0].toUpperCase()+type.slice(1)}${pascal(range.label)}`
      items.push({id,kind:'relation',label:`${type} ${range.label}`,definition:fact.statement,module:'unclassified',relationType:type,domain:domain.id,range:range.id,sourceName:fact.predicate??'',sourceType:'document',verificationStatus:'unverified',confidence:fact.confidence??'medium',evidence:[...fact.evidence]})
    }else if(fact.type==='attribute'){
      const domain=addClass(fact.subject,fact)
      if(!domain)continue
      const name=pascal(fact.predicate||fact.object||'attribute')
      items.push({id:base+`${pascal(domain.label)}${name}`,kind:'field',label:String(fact.object||fact.predicate||name),definition:fact.statement,module:'unclassified',domain:domain.id,sourceName:fact.predicate??'',sourceType:'document',verificationStatus:'unverified',confidence:fact.confidence??'medium',evidence:[...fact.evidence]})
    }
  }
  const unique=new Map(items.map(item=>[item.id,item]))
  return [...unique.values()].slice(0,120)
}

export function mergeDocumentCandidates(codeItems,candidates){
  const items=codeItems.map(item=>({...item,sourceType:item.sourceType??'code',verificationStatus:item.verificationStatus??'code-verified'}))
  const labels=new Map()
  for(const item of items){
    labels.set(normalized(item.label),item)
    if(item.sourceName)labels.set(normalized(item.sourceName),item)
    labels.set(normalized(item.id.split(':').at(-1)),item)
  }
  const conflicts=[]
  for(const candidate of candidates){
    const match=labels.get(normalized(candidate.label))??labels.get(normalized(candidate.sourceName))
    if(candidate.kind==='class'){
      if(match){
        if(match.kind!=='class'){conflicts.push(`${candidate.label} is a document class but code Schema has ${match.kind}`);continue}
        match.evidence=[...new Set([...match.evidence,...candidate.evidence])]
        match.sourceType='code+document'
        continue
      }
      items.push(candidate);labels.set(normalized(candidate.label),candidate);continue
    }
    if(candidate.kind==='relation'||candidate.kind==='field'){
      const domain=labels.get(normalized(candidate.domain?.split(':').at(-1)))?.id??candidate.domain
      const range=candidate.kind==='field'?candidate.range:labels.get(normalized(candidate.range?.split(':').at(-1)))?.id??candidate.range
      const same=items.find(item=>item.kind===candidate.kind&&item.domain===domain&&item.range===range&&item.relationType===candidate.relationType)
      if(same){same.evidence=[...new Set([...same.evidence,...candidate.evidence])];same.sourceType=same.sourceType==='document'?'document':'code+document';continue}
      if(!labels.has(normalized(candidate.domain?.split(':').at(-1)))||(candidate.kind==='relation'&&!labels.has(normalized(candidate.range?.split(':').at(-1))))){conflicts.push(`${candidate.id} references a document class absent from code Schema`);continue}
      items.push({...candidate,domain,range})
    }
  }
  return {items,conflicts:[...new Set(conflicts)]}
}
