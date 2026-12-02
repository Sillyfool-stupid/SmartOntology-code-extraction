"""Validate and publish the supported fragment of reusable ontology artifacts."""
import itertools
import hashlib
import json
import re
import signal

from pyparsing import ParseResults
from rdflib import BNode, Graph, Literal, Namespace, OWL, RDF, RDFS, SKOS, URIRef, Variable, XSD
from rdflib.collection import Collection
from rdflib.namespace import DCTERMS
from rdflib.plugins.sparql.parser import parseQuery
from rdflib.plugins.sparql.parserutils import CompValue
from rdflib.util import from_n3

from runtime import semantic

SO = Namespace('https://smart-ontology.invalid/vocab/')
SWRL = Namespace('http://www.w3.org/2003/11/swrl#')
SWRLB = Namespace('http://www.w3.org/2003/11/swrlb#')
COMPARATORS = {
    'eq': ('=', 'equal'), 'ne': ('!=', 'notEqual'), 'lt': ('<', 'lessThan'),
    'le': ('<=', 'lessThanOrEqual'), 'gt': ('>', 'greaterThan'), 'ge': ('>=', 'greaterThanOrEqual'),
}
VARIABLE = re.compile(r'[A-Za-z_][A-Za-z0-9_]{0,49}\Z')
IRI = re.compile(r'[A-Za-z][A-Za-z0-9+.-]*:[^\s<>"{}|^`\\]+\Z')


def iri(value):
    if not isinstance(value, str) or len(value) > 1800 or not IRI.fullmatch(value):
        raise ValueError('请填写有效的绝对 IRI')
    return URIRef(value)


def term(value, allow_variable=False):
    if not isinstance(value, str) or len(value) > 4000:
        raise ValueError('规则项或查询参数须为 RDF 项')
    if allow_variable and value.startswith('?') and VARIABLE.fullmatch(value[1:]):
        return Variable(value[1:])
    if value.startswith('<') and value.endswith('>'):
        return iri(value[1:-1])
    if value.startswith('"'):
        result = from_n3(value)
        if isinstance(result, Literal) and not result.ill_typed:
            if result.datatype:
                iri(str(result.datatype))
            if result.language and not re.fullmatch(r'[A-Za-z]+(?:-[A-Za-z0-9]+)*', result.language):
                raise ValueError('语种标签无效')
            return result
    raise ValueError('RDF 项须为 ?变量、<绝对 IRI> 或双引号字面量')


def rule_atoms(content, elements):
    if any(not isinstance(content.get(key), list) or not 1 <= len(content[key]) <= 12 for key in ('body', 'head')):
        raise ValueError('规则须包含前提和结论，各 1 至 12 个原子')
    allowed = {(item['kind'], item['id']) for item in elements}
    bound = set()
    types = {}
    parsed = []
    for part in ('body', 'head'):
        required = set()
        atoms = []
        for raw in content[part]:
            if not isinstance(raw, dict) or not isinstance(raw.get('terms'), list):
                raise ValueError('规则原子须包含 kind 和 terms')
            kind = raw.get('kind')
            terms = tuple(term(value, allow_variable=True) for value in raw['terms'])
            name = raw.get('name')
            if kind == 'compare':
                if part != 'body' or name not in COMPARATORS or len(terms) != 2 or any(isinstance(t, URIRef) for t in terms):
                    raise ValueError('比较原子只可用在前提中，须包含两个变量或字面量')
            elif kind == 'class' and ('class', name) in allowed:
                if len(terms) != 1 or isinstance(terms[0], Literal):
                    raise ValueError('类原子只接受一个变量或个体 IRI')
            elif kind == 'property' and sum((role, name) in allowed for role in ('relation', 'field')) == 1:
                if (len(terms) != 2 or isinstance(terms[0], Literal)
                        or isinstance(terms[1], URIRef) and ('field', name) in allowed
                        or isinstance(terms[1], Literal) and ('relation', name) in allowed):
                    raise ValueError('属性原子须匹配定义的对象属性或数据属性')
                kind = 'field' if ('field', name) in allowed else 'relation'
            else:
                raise ValueError('规则只能引用当前 Schema 中已声明的类或属性')
            variables = {value for value in terms if isinstance(value, Variable)}
            roles = {'class': ('iri',), 'relation': ('iri', 'iri'), 'field': ('iri', 'literal'), 'compare': ('literal', 'literal')}
            for value, role in zip(terms, roles[kind]):
                if isinstance(value, Variable) and types.setdefault(value, role) != role:
                    raise ValueError('同一变量不能同时表示个体和字面量')
            if part == 'body' and kind != 'compare':
                bound.update(variables)
            else:
                required.update(variables)
            atoms.append((kind, name, terms))
        if required - bound or not any(kind != 'compare' for kind, _, _ in atoms):
            raise ValueError('比较与结论变量须绑定在前提的类或属性中')
        parsed.append(atoms)
    return parsed


def check_query(content):
    query = content.get('sparql')
    if not isinstance(query, str) or not query.strip() or len(query) > 12000:
        raise ValueError('请提供 12000 字以内的 SPARQL 查询')
    query = query.strip()
    try:
        parsed = parseQuery(query)
    except Exception as error:
        raise ValueError('SPARQL 语法无效，请核对前缀、变量和括号') from error
    if parsed[1].name not in ('SelectQuery', 'AskQuery') or 'datasetClause' in parsed[1]:
        raise ValueError('模板仅支持本地图中的 SELECT 和 ASK 查询')
    stack = [parsed]
    variables = set()
    while stack:
        node = stack.pop()
        if isinstance(node, CompValue):
            if node.name == 'ServiceGraphPattern' or 'datasetClause' in node:
                raise ValueError('查询模板仅在本地图运行，不能访问 SERVICE 或外部数据集')
            stack.extend(node.values())
        elif isinstance(node, (list, tuple, ParseResults)):
            stack.extend(node)
        elif isinstance(node, Variable):
            variables.add(str(node))
    params = content.get('params', [])
    if not isinstance(params, list) or len(params) > 20 or any(
        not isinstance(key, str) or not VARIABLE.fullmatch(key) or key not in variables for key in params
    ) or len(params) != len(set(params)):
        raise ValueError('参数须为查询中出现的变量名，省略问号且不得重复')
    return query, params


def graph_facts(rows):
    if not isinstance(rows, list) or len(rows) > 20000:
        raise ValueError('实例须为三元组列表，单次最多处理 20000 条')
    graph = Graph()
    for row in rows:
        if not isinstance(row, list) or len(row) != 3 or any(not isinstance(value, str) or len(value) > 16000 for value in row):
            raise ValueError('实例须为有效的 RDF 三元组')
        subject, predicate, obj = (from_n3(value) for value in row)
        if not isinstance(subject, (URIRef, BNode)) or not isinstance(predicate, URIRef) or not isinstance(obj, (URIRef, BNode, Literal)):
            raise ValueError('实例须为有效的 RDF 三元组')
        graph.add((subject, predicate, obj))
    return graph


def bounded(action):
    if not hasattr(signal, "SIGALRM") or not hasattr(signal, "setitimer"):
        # Windows has no interval timer that can interrupt the calling thread.
        return action()
    def expired(*_):
        raise ValueError('执行超过 12 秒，请缩小实例范围或简化查询')
    previous = signal.signal(signal.SIGALRM, expired)
    try:
        signal.setitimer(signal.ITIMER_REAL, 12)
        return action()
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.signal(signal.SIGALRM, previous)


def run_query(content, rows, bindings, ttl=''):
    query, params = check_query(content)
    if not isinstance(bindings, dict) or set(bindings) != set(params):
        raise ValueError('参数值必须对应模板声明的全部参数')
    bindings = {name: term(value) for name, value in bindings.items()}
    graph = graph_facts(rows)
    if ttl:
        graph += semantic.graph(ttl)
    def execute():
        result = graph.query(query, initBindings=bindings)
        if result.type == 'ASK':
            return {'answer': bool(result.askAnswer)}
        fields = [str(value) for value in result.vars]
        results = [{name: value.n3() if value is not None else None for name, value in zip(fields, row)}
                   for row in itertools.islice(result, 101)]
        return {'columns': fields, 'rows': results[:100], 'truncated': len(results) > 100}
    return bounded(execute)


def triple(kind, name, values):
    return (values[0], RDF.type, iri(name)) if kind == 'class' else (values[0], iri(name), values[1])


def rule_on_facts(atoms, rows):
    body, head = atoms
    facts = graph_facts(rows)
    patterns = [triple(kind, name, values) for kind, name, values in body if kind != 'compare']
    filters = [f'FILTER({values[0].n3()} {COMPARATORS[name][0]} {values[1].n3()})'
               for kind, name, values in body if kind == 'compare']
    for kind, _, values in body:
        if kind == 'compare':
            continue
        for index, value in enumerate(values):
            if isinstance(value, Variable):
                dtype = 'isLiteral' if kind == 'field' and index == 1 else 'isIRI'
                filters.append(f'FILTER({dtype}({value.n3()}))')
    pattern = [' '.join(term.n3() for term in row) + ' .' for row in patterns]
    projection = '*' if any(isinstance(value, Variable) for row in patterns for value in row) else '(true AS ?matched)'
    query = f'SELECT {projection} WHERE {{ ' + ' '.join(pattern + filters) + ' } LIMIT 2001'
    conclusions = {}
    def execute():
        for index, result in enumerate(facts.query(query)):
            if index >= 2000:
                raise ValueError('规则匹配超过 2000 组，请缩小实例批次')
            matches = result.asdict()
            def bound(values):
                return tuple(matches[str(item)] if isinstance(item, Variable) else item for item in values)
            premises = [[value.n3() for value in bound(row)] for row in patterns]
            for kind, name, values in head:
                row = triple(kind, name, bound(values))
                if row not in facts:
                    conclusions.setdefault(row, premises)
        return [{'row': [value.n3() for value in row], 'premises': conclusions[row]}
                for row in sorted(conclusions, key=lambda row: tuple(value.n3() for value in row))]
    return bounded(execute)


def test_rule(atoms, rows, examples):
    predicted = rule_on_facts(atoms, rows)
    if not isinstance(examples, dict) or set(examples) != {'match', 'nonMatch', 'missing'}:
        raise ValueError('须提供命中、不命中和缺数据三组样例')
    checks = {}
    separate = set()
    for name, item in examples.items():
        if not isinstance(item, dict) or not isinstance(item.get('facts'), list) or len(item['facts']) > 100:
            raise ValueError('每组样例须包含 facts 数组，最多 100 条')
        facts = frozenset(graph_facts(item['facts']))
        if facts in separate or (name == 'nonMatch' and not facts):
            raise ValueError('三组样例须有不同的输入，不命中组须提供观测事实')
        separate.add(facts)
        expected = graph_facts(item.get('expected', []))
        if (name == 'match') != bool(expected):
            raise ValueError('命中样例须填写预期推断，另外两组的预期应为空')
        actual = [entry['row'] for entry in rule_on_facts(atoms, item['facts'])]
        checks[name] = {'passed': set(graph_facts(actual)) == set(expected),
                        'expected': len(expected), 'actual': actual}
    return {'passed': all(item['passed'] for item in checks.values()), 'checks': checks,
            'inferences': predicted[:100], 'inferenceCount': len(predicted)}


def write_rule(graph, node, atoms):
    graph.add((node, RDF.type, SWRL.Imp))
    variables = {}
    def atom_term(value):
        if not isinstance(value, Variable):
            return value
        if value not in variables:
            variables[value] = URIRef(f'{node}/variable/{value}')
            graph.add((variables[value], RDF.type, SWRL.Variable))
        return variables[value]
    for part, relation in zip(atoms, (SWRL.body, SWRL.head)):
        nodes = []
        for kind, name, values in part:
            atom = BNode()
            nodes.append(atom)
            args = [atom_term(value) for value in values]
            if kind == 'compare':
                graph.add((atom, RDF.type, SWRL.BuiltinAtom))
                graph.add((atom, SWRL.builtin, SWRLB[COMPARATORS[name][1]]))
                items = BNode()
                Collection(graph, items, args)
                graph.add((atom, SWRL.arguments, items))
            else:
                atom_type = {'class': SWRL.ClassAtom, 'field': SWRL.DatavaluedPropertyAtom, 'relation': SWRL.IndividualPropertyAtom}[kind]
                graph.add((atom, RDF.type, atom_type))
                graph.add((atom, SWRL.classPredicate if kind == 'class' else SWRL.propertyPredicate, iri(name)))
                graph.add((atom, SWRL.argument1, args[0]))
                if len(args) == 2:
                    graph.add((atom, SWRL.argument2, args[1]))
        items = BNode()
        Collection(graph, items, nodes)
        graph.add((node, relation, items))


def concept_iri(scheme, entry):
    key = f"{entry['label']}\0{entry['language']}".encode("utf-8")
    return URIRef(f"{scheme}/concept/{hashlib.sha256(key).hexdigest()[:20]}")


def write_skos(graph, base, version_iri, version_info, assets, created=None, modified=None):
    glossaries = [item for item in assets if item["kind"] == "glossary"]
    if not glossaries:
        raise ValueError("没有可发布的 SKOS 术语表")
    graph.bind("skos", SKOS)
    graph.bind("dcterms", DCTERMS)
    graph.bind("owl", OWL)
    for item in glossaries:
        scheme_series = URIRef(f"{base}/vocabulary/{item['id']}")
        scheme = URIRef(f"{version_iri}/vocabulary/{item['id']}")
        graph.add((scheme, RDF.type, SKOS.ConceptScheme))
        graph.add((scheme, DCTERMS.isVersionOf, scheme_series))
        graph.add((scheme, RDFS.label, Literal(item["title"])))
        if version_info:
            graph.add((scheme, OWL.versionInfo, Literal(version_info)))
        if created:
            graph.add((scheme, DCTERMS.created, Literal(created, datatype=XSD.dateTime)))
        if modified:
            graph.add((scheme, DCTERMS.modified, Literal(modified, datatype=XSD.dateTime)))
        for entry in item["content"]["terms"]:
            concept = concept_iri(scheme_series, entry)
            graph.add((concept, RDF.type, SKOS.Concept))
            graph.add((concept, SKOS.inScheme, scheme))
            graph.add((concept, SKOS.prefLabel, Literal(entry["label"], lang=entry["language"])))
            graph.add((concept, SKOS.definition, Literal(entry["definition"], lang=entry["language"])))
            for label in entry["aliases"]:
                graph.add((concept, SKOS.altLabel, Literal(label, lang=entry["language"])))
            if entry["schemaTerm"]:
                graph.add((concept, SO.denotes, iri(entry["schemaTerm"])))


def write_publication(graph, ontology, assets, flows, base, publication=None):
    graph.bind('so', SO)
    graph.bind('swrl', SWRL)
    graph.bind('swrlb', SWRLB)
    graph.bind('skos', SKOS)
    elements = semantic.elements(graph)
    owner = ontology
    if publication:
        owner = publication
        graph.add((publication, RDF.type, SO.Publication))
        graph.add((publication, DCTERMS.isVersionOf, ontology))
        graph.add((ontology, SO.hasPublication, publication))
    if base:
        graph.add((owner, DCTERMS.isVersionOf, URIRef(base)))
    for item in assets:
        node = URIRef(f"{owner}/artifact/{item['id']}")
        graph.add((owner, SO.includesArtifact, node))
        graph.add((node, RDFS.label, Literal(item['title'])))
        content = item['content']
        if item['kind'] == 'rule':
            write_rule(graph, node, rule_atoms(content, elements))
        elif item['kind'] == 'query':
            graph.add((node, RDF.type, SO.QueryTemplate))
            graph.add((node, SO.sparql, Literal(content['sparql'])))
            graph.add((node, SO.businessQuestion, Literal(content['question'])))
            for name in content['params']:
                graph.add((node, SO.parameter, Literal(name)))
        else:
            graph.add((node, RDF.type, SKOS.ConceptScheme))
            scheme_series = URIRef(f"{base}/vocabulary/{item['id']}")
            graph.add((node, DCTERMS.isVersionOf, scheme_series))
            for entry in content['terms']:
                concept = concept_iri(scheme_series, entry)
                graph.add((concept, RDF.type, SKOS.Concept))
                graph.add((concept, SKOS.inScheme, node))
                graph.add((concept, SKOS.prefLabel, Literal(entry['label'], lang=entry['language'])))
                graph.add((concept, SKOS.definition, Literal(entry['definition'], lang=entry['language'])))
                for label in entry['aliases']:
                    graph.add((concept, SKOS.altLabel, Literal(label, lang=entry['language'])))
                if entry['schemaTerm']:
                    graph.add((concept, SO.denotes, iri(entry['schemaTerm'])))
    for flow in flows:
        root = URIRef(f"{owner}/flow/{flow['id']}")
        node = lambda key: URIRef(f'{root}/step/{key}')
        graph.add((root, RDF.type, SO.Workflow))
        graph.add((root, RDFS.label, Literal(flow.get('title') or '案例流程')))
        graph.add((owner, SO.includesArtifact, root))
        graph.add((root, SO.start, node(flow['start'])))
        for step in flow['nodes'].values():
            current = node(step['id'])
            graph.add((current, RDF.type, SO.WorkflowStep))
            graph.add((root, SO.step, current))
            graph.add((current, RDFS.label, Literal(step['title'])))
            for edge in step['edges']:
                branch = URIRef(f"{root}/branch/{edge['id']}")
                graph.add((current, SO.transition, branch))
                graph.add((branch, RDF.type, SO.WorkflowTransition))
                graph.add((branch, RDFS.label, Literal(edge['label'])))
                graph.add((branch, SO.target, node(edge['to'])))
                if 'conditionText' in edge:
                    graph.add((branch, SO.conditionText, Literal(edge['conditionText'])))
                elif 'conditions' in edge or step['field']:
                    conditions = edge.get('conditions', [{'field': step['field'], 'op': 'eq', 'value': edge.get('equals')}])
                    graph.add((branch, SO.conditions, Literal(json.dumps(conditions, ensure_ascii=False), datatype=RDF.JSON)))
