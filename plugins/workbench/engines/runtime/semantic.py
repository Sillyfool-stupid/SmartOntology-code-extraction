import json
from urllib.parse import urlsplit
from rdflib import BNode, Graph, Literal, Namespace, URIRef, RDF, RDFS, OWL, XSD, SH
from rdflib.compare import to_canonical_graph
from rdflib.namespace import DCTERMS
from rdflib.util import from_n3

WB = Namespace("urn:workbench:annotation:")
KINDS = {
    "class": OWL.Class,
    "relation": OWL.ObjectProperty,
    "field": OWL.DatatypeProperty,
}
MODULES = {
    "domain", "task", "application", "upper", "unclassified",
    "领域", "任务", "应用", "上层", "待归类",
}
INCLUDES = {
    side: tuple(URIRef(f"{scheme}://schema.org/{side}Includes") for scheme in ("https", "http"))
    for side in ("domain", "range")
}


def graph(ttl):
    return Graph().parse(data=ttl, format="turtle") if ttl.strip() else Graph()


def ident(value):
    if (
        not isinstance(value, str)
        or urlsplit(value).scheme not in ("http", "https", "urn")
        or any(c in value for c in '<>" {}\n\r')
    ):
        raise ValueError("标识须为完整 IRI")
    return URIRef(value)


def elements(g):
    result = []
    kinds = {
        "class": set(g.subjects(RDF.type, OWL.Class))
        | set(g.subjects(RDF.type, RDFS.Class)),
        "relation": set(g.subjects(RDF.type, OWL.ObjectProperty)),
        "field": set(g.subjects(RDF.type, OWL.DatatypeProperty)),
    }
    for kind, nodes in kinds.items():
        for term in sorted(nodes, key=str):
            if not isinstance(term, URIRef):
                continue

            def first(p, default=""):
                return str(next(g.objects(term, p), default))

            def values(p):
                return sorted(
                    str(x) for x in g.objects(term, p) if isinstance(x, URIRef)
                )

            def structural(p):
                return any(isinstance(x, BNode) for x in g.objects(term, p))

            parents = values(RDFS.subClassOf)
            domains = values(RDFS.domain)
            ranges = values(RDFS.range)
            classified = first(WB.module, "待归类")
            facet = first(WB.facet)
            if (
                not facet
                and kind == "class"
                and (WB.Action in set(g.transitive_objects(term, RDFS.subClassOf)))
            ):
                facet = "action"
            statuses = {
                k: str(v)
                for k, v in (
                    ("parent", next(g.objects(term, WB.parentState), "")),
                    ("domain", next(g.objects(term, WB.domainState), "")),
                    ("range", next(g.objects(term, WB.rangeState), "")),
                )
                if v
            }
            typing = {}
            if kind in ("relation", "field"):
                for side, predicates in INCLUDES.items():
                    options = sorted({value for predicate in predicates for value in values(predicate)})
                    if options:
                        typing[f"{side}_includes"] = options
                    for citation in g.objects(term, WB[side + "Evidence"]):
                        try:
                            record = json.loads(str(citation))
                        except ValueError:
                            continue
                        if isinstance(record, dict) and all(isinstance(record.get(key), str) for key in ("anchor", "quote")):
                            typing.setdefault("field_evidence", {}).setdefault(side, []).append(record)
            details = {}
            if facet == "action":
                details = {
                    key: sorted(str(value) for value in g.objects(term, p))
                    for key, p in (
                        ("preconditions", WB.precondition),
                        ("conditions", WB.condition),
                        ("next", WB.next),
                    )
                }
            result.append(
                dict(
                    id=str(term),
                    kind=kind,
                    facet=facet,
                    label=first(RDFS.label, str(term).split("#")[-1].split("/")[-1]),
                    definition=first(RDFS.comment),
                    module=classified if classified in MODULES else "待归类",
                    sourceName=first(WB.sourceName),
                    relationType=first(WB.relationType),
                    sourceType=first(WB.sourceType),
                    verificationStatus=first(WB.verificationStatus),
                    confidence=first(WB.confidence),
                    domain=next(iter(domains), ""),
                    range=next(iter(ranges), ""),
                    parent=next(iter(parents), ""),
                    domain_values=domains,
                    range_values=ranges,
                    parent_values=parents,
                    complex_fields=[
                        key
                        for key, p in (
                            ("parent", RDFS.subClassOf),
                            ("domain", RDFS.domain),
                            ("range", RDFS.range),
                        )
                        if structural(p)
                    ],
                    field_states=statuses,
                    unit=first(WB.unit),
                    required=first(WB.required) == "true",
                    allowed=sorted(map(str, g.objects(term, WB.allowed))),
                    evidence=sorted(map(str, g.objects(term, WB.evidence))),
                    questions=sorted(map(str, g.objects(term, WB.question))),
                    details=details,
                    **typing,
                )
            )
    by_id = {e["id"]: e for e in result}
    restrictions = set(g.subjects(RDF.type, OWL.Restriction))
    shapes = (
        set(g.subjects(RDF.type, SH.NodeShape))
        | set(g.subjects(RDF.type, SH.PropertyShape))
        | set(g.objects(None, SH.property))
    )
    if restrictions or shapes:
        canonical = to_canonical_graph(g)
        restrictions = set(canonical.subjects(RDF.type, OWL.Restriction))
        shapes = (
            set(canonical.subjects(RDF.type, SH.NodeShape))
            | set(canonical.subjects(RDF.type, SH.PropertyShape))
            | set(canonical.objects(None, SH.property))
        )
        for node in sorted(restrictions | shapes, key=str):
            is_owl = node in restrictions
            owners = set(canonical.subjects(RDFS.subClassOf, node)) | set(
                canonical.subjects(OWL.equivalentClass, node)
            )
            owners |= set(canonical.objects(node, SH.targetClass))
            for parent in canonical.subjects(SH.property, node):
                owners.update(canonical.objects(parent, SH.targetClass))
            owners = sorted(str(v) for v in owners if isinstance(v, URIRef))
            path = next(
                canonical.objects(node, OWL.onProperty if is_owl else SH.path), None
            )
            inherited = by_id.get(owners[0], {}) if owners else {}
            label = str(
                next(
                    canonical.objects(node, RDFS.label),
                    by_id.get(str(path), {}).get("label", "约束"),
                )
            )
            result.append(
                dict(
                    id=node.n3(),
                    kind="constraint",
                    facet="constraint",
                    label=label,
                    definition=str(next(canonical.objects(node, RDFS.comment), "")),
                    module=inherited.get("module", "待归类"),
                    domain=next(iter(owners), ""),
                    range="",
                    parent="",
                    domain_values=owners,
                    range_values=[],
                    parent_values=[],
                    complex_fields=[],
                    field_states={},
                    unit="",
                    required=False,
                    allowed=[],
                    evidence=sorted(map(str, canonical.objects(node, WB.evidence))),
                    questions=inherited.get("questions", []),
                    details={
                        "expression": "OWL" if is_owl else "SHACL",
                        "field": str(path) if path is not None else "",
                        "conditions": [
                            [str(p), o.n3()]
                            for p, o in sorted(
                                canonical.predicate_objects(node),
                                key=lambda pair: tuple(map(str, pair)),
                            )
                            if p != RDF.type
                        ],
                    },
                )
            )
    return result


def edit_many(ttl, operations):
    g = graph(ttl)
    for op in operations:
        _edit(g, op)
    return g.serialize(format="turtle")


def _edit(g, op):
    subject = ident(op["id"])
    action = op.get("action", "upsert")
    if action in ("delete", "merge"):
        if not any(g.triples((subject, None, None))):
            raise ValueError("元素不存在")
        if action == "merge":
            target = ident(op["target"])
            if subject == target or not (
                set(g.objects(subject, RDF.type)) & set(g.objects(target, RDF.type))
            ):
                raise ValueError("合并目标须为同类的其他元素")
        for triple in list(g):
            if subject in triple:
                g.remove(triple)
                if action == "merge":
                    changed = tuple(target if x == subject else x for x in triple)
                    if changed[0] != changed[2] and not (
                        triple[0] == subject and triple[1] in (RDFS.label, RDFS.comment)
                    ):
                        g.add(changed)
    elif action == "upsert":
        tp = KINDS[op["kind"]]
        if not op["label"].strip():
            raise ValueError("名称不能为空")
        g.add((subject, RDF.type, tp))
        for key, p in [
            ("label", RDFS.label),
            ("definition", RDFS.comment),
            ("module", WB.module),
            ("parent", RDFS.subClassOf),
            ("domain", RDFS.domain),
            ("range", RDFS.range),
            ("unit", WB.unit),
            ("required", WB.required),
            ("allowed", WB.allowed),
            ("evidence", WB.evidence),
            ("questions", WB.question),
            ("facet", WB.facet),
            ("preconditions", WB.precondition),
            ("conditions", WB.condition),
            ("next_steps", WB.next),
            ("parent_state", WB.parentState),
            ("domain_state", WB.domainState),
            ("range_state", WB.rangeState),
        ]:
            if key not in op:
                continue
            value = op[key]
            if key == "module" and value not in MODULES:
                raise ValueError("模块无效")
            if key == "facet" and value not in ("", "action", "constraint"):
                raise ValueError("元素用途无效")
            if key.endswith("_state") and value not in ("", "none", "pending"):
                raise ValueError("字段状态无效")
            if key in ("parent", "domain", "range"):
                listed_predicates = INCLUDES.get(key, ())
                existing_targets = {target for predicate in (p, *listed_predicates) for target in g.objects(subject, predicate)}
                if listed_predicates and (subject, p, None) not in g:
                    p = next((predicate for predicate in listed_predicates if (subject, predicate, None) in g), p)
                for target in list(g.objects(subject, p)):
                    if not isinstance(target, BNode):
                        g.remove((subject, p, target))
                state = getattr(WB, key + "State")
                g.remove((subject, state, None))
                for includes in listed_predicates:
                    if includes != p:
                        g.remove((subject, includes, None))
                g.remove((subject, WB[key + "Evidence"], None))
            else:
                g.remove((subject, p, None))
            for item in value if isinstance(value, list) else [value]:
                if item is None or item == "":
                    continue
                term = (
                    ident(item)
                    if key in ("parent", "domain", "range")
                    else Literal(item)
                )
                if (
                    key in ("parent", "domain", "range")
                    and not str(term).startswith(str(XSD))
                    and term not in (OWL.Thing, RDFS.Resource, RDFS.Literal)
                    and term not in existing_targets
                    and not any(g.triples((term, RDF.type, None)))
                    and not any((None, predicate, term) in g for predicate in (
                        RDFS.subClassOf, RDFS.domain, RDFS.range, *INCLUDES["domain"], *INCLUDES["range"],
                    ))
                ):
                    raise ValueError("关系端点须指向已定义的类型")
                if key == "parent" and (
                    term == subject
                    or subject in g.transitive_objects(term, RDFS.subClassOf)
                ):
                    raise ValueError("上下位关系不能成环")
                g.add((subject, p, term))
    else:
        raise ValueError("不支持的编辑")


def freeze(ttl, iri, version_iri=None, version_info=None, prior_version=None, compatibility=None,
           created=None, modified=None):
    g = graph(ttl)
    if not any(e["kind"] != "constraint" for e in elements(g)):
        raise ValueError("本体至少需要一个命名类或属性")
    dest = ident(iri)
    versioning = {OWL.versionIRI, OWL.versionInfo, OWL.priorVersion, OWL.backwardCompatibleWith,
                  OWL.incompatibleWith, DCTERMS.isVersionOf, DCTERMS.created, DCTERMS.modified}
    for old in list(g.subjects(RDF.type, OWL.Ontology)):
        for _, p, o in list(g.triples((old, None, None))):
            g.remove((old, p, o))
            if p not in versioning:
                g.add((dest, p, o))
    g.add((dest, RDF.type, OWL.Ontology))
    if version_iri:
        version = ident(version_iri)
        g.add((dest, OWL.versionIRI, version))
        g.add((version, DCTERMS.isVersionOf, dest))
    if version_info:
        g.add((dest, OWL.versionInfo, Literal(version_info)))
    if prior_version:
        prior = ident(prior_version)
        g.add((dest, OWL.priorVersion, prior))
        if compatibility == "backwardCompatible":
            g.add((dest, OWL.backwardCompatibleWith, prior))
        elif compatibility == "incompatible":
            g.add((dest, OWL.incompatibleWith, prior))
    if created:
        g.add((dest, DCTERMS.created, Literal(created, datatype=XSD.dateTime)))
    if modified:
        g.add((dest, DCTERMS.modified, Literal(modified, datatype=XSD.dateTime)))
    return g.serialize(format="turtle")


def triple(row):
    if len(row) != 3:
        raise ValueError("事实应包含主语、谓语、宾语")
    terms = tuple(from_n3(v) for v in row)
    if (
        not isinstance(terms[0], URIRef)
        or not isinstance(terms[1], URIRef)
        or not isinstance(terms[2], (URIRef, Literal))
    ):
        raise ValueError("请使用完整 RDF IRI 或引号包围的字面量")
    return terms
