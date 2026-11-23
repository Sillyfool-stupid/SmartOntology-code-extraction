"""Deterministic checks over a Smart-Ontology draft and its original input snapshot."""

from collections import Counter, defaultdict
from hashlib import sha256

from ontocast.onto.property_sides import side_classes
from ontocast.onto.well_known import well_known_role
from pyshacl import validate
from pyshacl.errors import ReportableRuntimeError
from rdflib import Graph, OWL, RDF, RDFS, SKOS, URIRef
from rdflib.exceptions import ParserError
from rdflib.namespace import SH

from runtime import semantic
from runtime.material_text import source_location
from schema_typing import UNSPECIFIC, clean
from semantic_profile import PROFILE, TEMPLATES, citation


OPERATIONAL_EVIDENCE = {
    "S09": "明确语义版本的责任人、变更和发布记录。",
    "S13": "确认具备触发条件、动作和例外的对照规则。",
    "S15": "定义可核对的输入、输出及其类型。",
    "S17": "提供简单服务的可查顺序与步骤依赖。",
    "S18": "明确复杂服务的分支、状态与退出条件。",
    "S19": "指定需受访问控制的数据或操作对象。",
    "S20": "确认授权主体、受权角色和职责边界。",
    "S21": "提供允许或拒绝的授权规则及生效条件。",
    "S22": "列出受权限约束的具体操作。",
    "S23": "确认可复现的查询、预期答案和缺失输入行为。",
    "S24": "提供实际检索场景和可检验的检索要求。",
    "S25": "提供用于发现缺失或不一致数据的检查条件。",
    "S26": "标明已验证的模板、版本和参数。",
    "S27": "确定统计口径、查询和示例输出。",
    "S28": "定义关联路径、查询和预期结果。",
    "S29": "提供允许写入的状态变更、授权和校验条件。",
}


def assess(ttl, records, plan, context):
    report = {"profile": PROFILE, "schemaDigest": sha256(ttl.encode()).hexdigest(), "checks": [], "findings": []}
    findings = report["findings"]

    def check(code, label, status):
        report["checks"].append(dict(code=code, label=label, status=status))

    def issue(code, item, message, severity="pending"):
        findings.append(dict(code=code, element=item, message=message, severity=severity))

    try:
        graph = semantic.graph(ttl)
    except (ValueError, SyntaxError, ParserError) as error:
        check("RDF", "Turtle 解析", "fail")
        issue("RDF", "", str(error)[:400], "fail")
        graph = Graph()
    else:
        check("RDF", "Turtle 解析", "pass")

    elements = semantic.elements(graph)
    by_id = {item["id"]: item for item in elements}
    classes = {URIRef(item["id"]) for item in elements if item["kind"] == "class"}
    declarations = count_schema(graph, elements, classes, issue)
    check("STRUCTURE", "命名元素、端点与有限类公理", "fail" if any(
        item["severity"] == "fail" for item in findings
    ) else "pending" if findings else "pass")
    check("OWL_DL", "完整 OWL DL 推理", "not_run")
    assess_shapes(graph, context.get("factRows", []), check, issue)

    passages = {row["id"]: clean(row["text"]) for row in records}
    anchors = {row["id"]: source_location(row) for row in records}
    report["sourceAnchors"] = [{"id": key, **anchor} for key, anchor in anchors.items()]
    retained = set(context.get("retained", [])) if context.get("edited") else None
    supplements = context.get("supplements", {})
    refinements = context.get("refinements", {})
    report["preparation"] = plan.get("preparation", "not_run")
    report["templates"] = []
    for code, template in TEMPLATES.items():
        prepared = plan.get("entries", {}).get(code, {})
        statements = []
        for row in prepared.get("statements", []):
            ref = citation(row, passages)
            if ref:
                statements.append({**row, **ref, **anchors[ref["anchor"]]})
            else:
                issue("CITATION", code, "陈述引文无法在固定材料版本中复核。")
        accepted_iris = declarations.get(code, set())
        bound = [iri for iri in plan.get("bindings", {}).get(code, []) if iri in accepted_iris and iri in by_id
                 and (retained is None or iri in retained)]
        supplement = supplements.get(code)
        refinement = refinements.get(code)
        refined_iris = (refinement or {}).get("witnesses", [])
        verified = bool(refined_iris and all(iri in accepted_iris and iri in by_id for iri in refined_iris))
        gaps = []
        if supplement and supplement["kind"] == "not_applicable":
            status, gap, bound = "not_applicable", supplement["note"], []
        elif verified:
            status, bound = "mapped", refined_iris
            gap = refinement.get("remaining") or "本次采纳的元素已通过本条的结构复检。"
            if refinement.get("remaining"):
                gaps.append("remaining")
        elif bound and statements and not supplement:
            status = "mapped"
            gap = prepared.get("gap") or "映射已通过结构检查，业务含义待专家审阅。"
            if prepared.get("gap"):
                gaps.append("remaining")
        else:
            status = "pending"
            if not statements and not (supplement or {}).get("evidence"):
                gaps.append("source")
            gaps.append("artifact" if code in OPERATIONAL_EVIDENCE else "mapping")
            if supplement:
                gaps.append("recheck")
                gap = (refinement or {}).get("remaining") or "专家已补充信息，待本条对应的 Schema 元素或规则通过复检。"
            elif statements:
                gap = prepared.get("gap") or "有原文依据，待确认可执行产物或与 Schema 元素的映射。"
            elif prepared.get("gap"):
                gap = prepared["gap"]
            else:
                gap = "缺少可复核的原文陈述，请补充材料或由专家说明该项适用范围。"
            if code in OPERATIONAL_EVIDENCE:
                gap += OPERATIONAL_EVIDENCE[code]
        report["templates"].append(dict(id=code, **template, status=status, statements=statements,
                                        elements=[dict(id=iri, label=by_id[iri]["label"]) for iri in bound],
                                        gap=gap, gaps=gaps, refined=verified and status == "mapped"))

    report["counts"] = dict(Counter(item["kind"] for item in elements))
    report["summary"] = dict(mapped=sum(row["status"] == "mapped" for row in report["templates"]),
                             pending=sum(row["status"] == "pending" for row in report["templates"]),
                             notApplicable=sum(row["status"] == "not_applicable" for row in report["templates"]),
                             sourced=sum(bool(row["statements"] or (supplements.get(row["id"]) or {}).get("evidence"))
                                        for row in report["templates"]))
    report["goal"] = assess_goal(plan, context, passages, anchors)
    return report


def count_schema(graph, elements, classes, issue):
    """Read the same OWL, schema:...Includes and evidence annotations as the review UI."""
    witnesses = defaultdict(set)
    if not any(item["kind"] != "constraint" for item in elements):
        issue("EMPTY", "", "Schema 缺少命名类或属性。", "fail")
    for item in elements:
        kind, iri = item["kind"], item["id"]
        if kind == "constraint":
            continue
        node = URIRef(iri)
        if item["definition"]:
            witnesses["S08"].add(iri)
        else:
            issue("DEFINITION", iri, "缺少定义。")
        if not any(graph.objects(node, RDFS.label)):
            issue("LABEL", iri, "缺少显式名称。")
        if item["facet"] == "action":
            witnesses["S14"].add(iri)
            if item["details"].get("preconditions") and (node, semantic.WB.effect, None) in graph:
                witnesses["S16"].add(iri)
        if kind == "class" and any(isinstance(parent, URIRef) for parent in graph.objects(node, RDFS.subClassOf)):
            witnesses["S03"].add(iri)
        if kind in ("relation", "field"):
            complete = True
            for side in ("domain", "range"):
                expected = "datatype" if kind == "field" and side == "range" else "class"
                values = side_classes(node, [graph], side)
                acceptable = values and all(value not in UNSPECIFIC and (
                    well_known_role(str(value)) == expected or
                    (value in classes if expected == "class" else (value, RDF.type, RDFS.Datatype) in graph)
                ) for value in values)
                if item["field_states"].get(side) == "pending" or not acceptable:
                    issue("PROPERTY_SIDE", iri, ("定义域" if side == "domain" else "值域") + "待核对。")
                    complete = False
            if complete:
                witnesses["S01" if kind == "field" else "S02"].add(iri)
                witnesses["S05"].add(iri)
        for code, predicates in {
            "S04": (OWL.inverseOf, RDFS.subPropertyOf),
            "S06": (OWL.hasKey,),
            "S10": (SKOS.prefLabel, SKOS.altLabel),
            "S11": (SKOS.broader, SKOS.narrower, SKOS.inScheme),
            "S12": (SKOS.exactMatch, SKOS.closeMatch, SKOS.broadMatch, SKOS.narrowMatch),
        }.items():
            if any((node, predicate, None) in graph for predicate in predicates):
                witnesses[code].add(iri)
        if (node, RDF.type, OWL.TransitiveProperty) in graph or (node, RDF.type, OWL.SymmetricProperty) in graph:
            witnesses["S04"].add(iri)
    for property_shape, path in graph.subject_objects(SH.path):
        if any((property_shape, predicate, None) in graph for predicate in
               (SH.minInclusive, SH.maxInclusive, SH.minExclusive, SH.maxExclusive, SH.pattern, SH["in"])):
            witnesses["S07"].add(str(path))
    check_named_logic(graph, classes, issue)
    return witnesses


def check_named_logic(graph, classes, issue):
    """The finite profile's named subclass/disjointness check, including multiple parents."""
    direct = defaultdict(set)
    for child, parent in graph.subject_objects(RDFS.subClassOf):
        if isinstance(child, URIRef) and isinstance(parent, URIRef):
            direct[child].add(parent)
    for node in sorted(classes):
        parents, remaining = set(), list(direct[node])
        while remaining:
            parent = remaining.pop()
            if parent not in parents:
                parents.add(parent)
                remaining.extend(direct[parent] - parents)
        if node in parents:
            issue("CLASS_CYCLE", str(node), "命名类继承出现循环，请核对是否有意表达等价。")
        parents.add(node)
        if OWL.Nothing in parents or any(
            target in parents for parent in parents for target in graph.objects(parent, OWL.disjointWith)
        ):
            issue("UNSATISFIABLE_CLASS", str(node), "命名类同时继承了互斥类型或 owl:Nothing。", "fail")


def assess_shapes(graph, rows, check, issue):
    label = "SHACL Core 已确认实例"
    shapes = any((None, RDF.type, kind) in graph for kind in (SH.NodeShape, SH.PropertyShape))
    if not shapes or not rows:
        check("SHACL", label, "not_run")
        return
    if any((None, predicate, None) in graph for predicate in (SH.sparql, SH.js, SH.select, SH.ask)):
        check("SHACL", label, "unsupported")
        return
    data = Graph()
    for row in rows:
        data.add(semantic.triple(row))
    try:
        conforms, result, _ = validate(data, shacl_graph=graph, inference="none", advanced=False, js=False,
                                        do_owl_imports=False, meta_shacl=True, iterate_rules=False,
                                        allow_infos=False, allow_warnings=False)
    except (ReportableRuntimeError, ValueError) as error:
        check("SHACL", label, "fail")
        issue("SHACL", "", str(error)[:500], "fail")
        return
    check("SHACL", label, "pass" if conforms else "fail")
    if isinstance(result, Graph):
        for node in sorted(result.subjects(RDF.type, SH.ValidationResult), key=lambda node: (
            str(result.value(node, SH.focusNode)), str(result.value(node, SH.resultPath)),
            str(result.value(node, SH.resultMessage)),
        )):
            issue("SHACL", str(result.value(node, SH.focusNode) or ""),
                  str(result.value(node, SH.resultMessage) or "实例不符合约束。"), "fail")


def assess_goal(plan, context, passages, anchors):
    expectations = []
    for row in plan.get("goals", []):
        ref = citation(row.get("evidence") or {}, passages)
        expectations.append({**row, "evidence": {**ref, **anchors[ref["anchor"]]} if ref else None})
    card = context.get("card")
    replays = context.get("replays", [])
    passed = card and any(item["verdict"] == "pass" for item in replays)
    gap = ""
    if not passed:
        gap = ("本版本已有诊断记录，仍需完成正式验收。" if card and replays else
               "需以本版本为准确认验收判据，并用固定的正、反及缺失输入用例回放。")
    return dict(questions=context.get("questions", ""), expectations=expectations,
                approvedCard=card, reviewedFlow=context.get("flow"), replays=replays,
                status="reviewed" if passed else "pending", gap=gap)
