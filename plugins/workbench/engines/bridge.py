"""Transport between the DSH Host and the shared OntoCast/RDF implementation."""
import json
import os
import re
import sys
from urllib.parse import urlsplit


from runtime.material_text import source_anchor, source_location, source_records


def model_profile():
    profile = dict(url=os.environ["SMART_ONTOLOGY_MODEL_URL"],
                   model=os.environ["SMART_ONTOLOGY_MODEL_NAME"],
                   key=os.environ.get("SMART_ONTOLOGY_MODEL_KEY", ""))
    endpoint = urlsplit(profile["url"])
    if endpoint.scheme == "https" and endpoint.hostname == "api.deepseek.com" and profile["model"].startswith("deepseek-"):
        profile["budget"] = dict(protocol="openai", effort="off", output_tokens=8192, length_field="max_tokens")
        # DeepSeek counts reasoning toward max_tokens. Reserve room in the plan.
        profile["stages"] = {"ontology_plan": {"effort": "low", "output_tokens": 32768}}
    return profile


def business_questions(text):
    return [{"id": f"Q{i}", "text": line} for i, line in enumerate(text.splitlines(), 1) if line.strip()]


def finish_candidate(result, records, questions, profile, plan):
    from runtime import semantic
    from schema_typing import review_typing

    graph = semantic.graph(result["ttl"])
    print(json.dumps({"progress": dict(id="candidate-before-typing", stage="merge", status="success",
          title="合并导出 · 类型复核前", ttl=result["ttl"], elements=semantic.elements(graph), triples=len(graph))}, ensure_ascii=False), flush=True)
    plan["bindings"] = review_typing(graph, records, questions, profile, plan["entries"])
    print(json.dumps({"progress": dict(id="candidate-final", stage="merge", status="success",
          title="最终候选 · 类型复核后", ttl=graph.serialize(format="turtle"), elements=semantic.elements(graph), triples=len(graph))}, ensure_ascii=False), flush=True)
    return dict(result, ttl=graph.serialize(format="turtle"), elements=semantic.elements(graph), semanticProfile=plan)


def run(request):
    from runtime import semantic
    from rdflib import Graph, Literal, URIRef, XSD
    from rdflib.namespace import DCTERMS, OWL, RDF, PROV, RDFS

    mode = request["mode"]
    if mode == "preview-materials":
        gaps = []
        records = source_records(request["materials"], text_only=True, gaps=gaps, strict=False)
        return dict(records=[source_anchor(row) | {"quote": row["text"]} for row in records], gaps=gaps)
    if mode == "drafting-excerpts":
        from semantic_profile import source_excerpts

        records = source_records(request["materials"], text_only=True)
        anchors = {item["id"]: item for item in records}
        passages = list(source_excerpts(records).items())
        if len(passages) > 220:
            focus = request["focus"].strip().casefold()
            spaced = re.findall(r"[a-z0-9_]{3,}|[\u3400-\u9fff]+", (focus or request["questions"]).casefold())
            terms = set(term for word in spaced for term in (re.findall(r"(?=([\u3400-\u9fff]{2}))", word) or [word]))
            def score(entry):
                quote = entry[1]["quote"].casefold()
                return (bool(focus and focus in quote), sum(term in quote for term in terms))
            selected = {code for code, _ in sorted(passages, key=score, reverse=True)[:220]}
            passages = [part for part in passages if part[0] in selected]
        return {code: dict(value, **source_location(anchors[value["anchor"]]))
                for code, value in passages}
    if mode == "prepare-schema":
        from semantic_profile import generation_guidance, prepare

        records = source_records(request["materials"])
        plan = prepare(records, business_questions(request["questions"]), model_profile())
        return dict(records=records, plan=plan, guidance=generation_guidance(plan))
    if mode in ("check-asset", "run-asset"):
        from semantic_assets import check_query, rule_atoms, rule_on_facts, run_query, test_rule

        content = request["content"]
        if request["kind"] == "query":
            if mode == "run-asset":
                return run_query(content, request["rows"], request["bindings"], request["ttl"])
            sparql, params = check_query(content)
            return dict(sparql=sparql, params=params)
        atoms = rule_atoms(content, semantic.elements(semantic.graph(request["ttl"])))
        if mode == "check-asset":
            return dict(valid=True)
        if request["examples"] is not None:
            return test_rule(atoms, request["rows"], request["examples"])
        inferences = rule_on_facts(atoms, request["rows"])
        return dict(inferences=inferences[:100], inferenceCount=len(inferences))
    if mode == "finish-schema":
        return finish_candidate(request["candidate"], request["records"], business_questions(request["questions"]),
                                model_profile(), request["plan"])
    if mode == "assess-schema":
        from schema_quality import assess

        return assess(request["ttl"], source_records(request["materials"]),
                      request.get("semanticProfile") or {}, request["context"])
    if mode == "verify-quality-source":
        from schema_typing import clean
        from semantic_profile import citation

        records = source_records(request["materials"])
        ref = citation(request["evidence"], {row["id"]: clean(row["text"]) for row in records})
        if not ref:
            raise ValueError("引文须来自已确认材料中的所选位置")
        anchor = next(row for row in records if row["id"] == ref["anchor"])
        return dict(ref, **source_location(anchor))
    if mode == "semantica":
        from semantica_bridge import generate
        return generate(request)
    if mode == "ontogpt":
        from ontogpt_bridge import extract
        return extract(request, source_records(request["materials"]))
    if mode == "ontology" or mode == "facts":
        from runtime import adapters

        records = source_records(request["materials"])
        profile = model_profile()
        questions = business_questions(request["questions"])
        guidance = ""
        if mode == "ontology":
            from schema_typing import GUIDANCE
            from semantic_profile import generation_guidance, prepare

            plan = prepare(records, questions, profile)
            guidance = GUIDANCE + "\n" + generation_guidance(plan)
        ttl, raw = adapters.run_cast(mode, records, questions, profile,
                                     seed=request.get("ttl", ""), iri=request.get("iri", ""),
                                     goal=request["title"], ontology_guidance=guidance)
        anchors = [source_anchor(row) for row in records]
        result = dict(ttl=ttl, raw=raw, anchors=anchors)
        if mode == "ontology":
            return finish_candidate(result, records, questions, profile, plan)
        else:
            types = {e["id"] for e in semantic.elements(semantic.graph(request["ttl"])) if e["kind"] == "class"}
            properties = {e["id"] for e in semantic.elements(semantic.graph(request["ttl"])) if e["kind"] in ("relation", "field")}
            links = {}
            for entry in raw:
                for link in entry.get("links", []):
                    links.setdefault(tuple(link["row"]), set()).update(link["anchors"])
            graph = semantic.graph(ttl)
            result["facts"] = []
            for subject, predicate, target in sorted(graph, key=lambda triple: tuple(term.n3() for term in triple)):
                row = [term.n3() for term in (subject, predicate, target)]
                result["facts"].append(dict(row=row, evidence=sorted(links.get(tuple(row), ())),
                                            schemaBound=str(target) in types if predicate == RDF.type else str(predicate) in properties,
                                            conflict=predicate != RDF.type and len(set(graph.objects(subject, predicate))) > 1))
        return result
    if mode == "inspect":
        g = Graph().parse(data=request["ttl"], format=request.get("format", "turtle"))
        elements = semantic.elements(g)
        if not elements:
            raise ValueError("Schema 至少需要一个命名类、属性或关系")
        source = next((str(item) for _, item in g.subject_objects(OWL.versionIRI) if isinstance(item, URIRef)), None)
        return dict(ttl=g.serialize(format="turtle"), elements=elements, source=source)
    if mode == "adjust":
        ttl = semantic.edit_many(request["ttl"], request["operations"])
        return dict(ttl=ttl, elements=semantic.elements(semantic.graph(ttl)))
    if mode == "correct-fact":
        return [term.n3() for term in semantic.triple(request["row"])]
    if mode == "fuse":
        left = semantic.graph(request["left"])
        right = semantic.graph(request["right"])
        for operation in request["resolutions"]:
            a, b = map(semantic.ident, (operation["left"], operation["right"]))
            choice = operation["choice"]
            if choice == "split" and a == b:
                destination = semantic.ident(operation["replacement"])
                for triple in list(right):
                    if b in triple:
                        right.remove(triple)
                        right.add(tuple(destination if term == b else term for term in triple))
            elif choice in {"left", "right", "merge"}:
                discarded, removed, retained = (left, a, b) if choice == "right" else (right, b, a)
                for triple in list(discarded):
                    if removed not in triple:
                        continue
                    discarded.remove(triple)
                    if triple[0] == removed and (removed == retained or choice == "merge" and triple[1] in {RDFS.label, RDFS.comment}):
                        continue
                    if triple[0] != removed or choice == "merge":
                        candidate = tuple(retained if term == removed else term for term in triple)
                        if candidate[0] != candidate[2]:
                            discarded.add(candidate)
        combined = left + right
        return dict(ttl=combined.serialize(format="turtle"), elements=semantic.elements(combined))
    if mode == "freeze":
        ttl = semantic.freeze(request["ttl"], request["iri"], request.get("versionIri"),
                              request.get("versionInfo"), request.get("priorVersion"),
                              request.get("compatibility"), request.get("created"), request.get("modified"))
        return dict(ttl=ttl, elements=semantic.elements(semantic.graph(ttl)))
    if mode == "export-skos":
        from semantic_assets import write_skos
        g = Graph()
        write_skos(g, request["iri"], request.get("versionIri", request["iri"]), request.get("versionInfo"),
                   request.get("assets", []), request.get("created"), request.get("modified"))
        return dict(content=g.serialize(format="turtle"))
    if mode == "export":
        g = semantic.graph(request["ttl"])
        ontology = URIRef(request["iri"])
        version_iri = URIRef(request.get("versionIri") or request["iri"])
        publication = URIRef(request["publicationIri"]) if request.get("publicationIri") else None
        if request.get("publicationIri"):
            from semantic_assets import write_publication
            write_publication(g, ontology, request["assets"], request["flows"], request["iri"], publication)
        g.add((ontology, OWL.versionIRI, version_iri))
        if request.get("versionInfo"):
            g.add((ontology, OWL.versionInfo, Literal(request["versionInfo"])))
        if request.get("priorVersion"):
            prior = URIRef(request["priorVersion"])
            g.add((ontology, OWL.priorVersion, prior))
            if request.get("compatibility") == "backwardCompatible":
                g.add((ontology, OWL.backwardCompatibleWith, prior))
            elif request.get("compatibility") == "incompatible":
                g.add((ontology, OWL.incompatibleWith, prior))
        g.add((version_iri, DCTERMS.isVersionOf, ontology))
        if request.get("created"):
            g.add((ontology, DCTERMS.created, Literal(request["created"], datatype=XSD.dateTime)))
        if request.get("modified"):
            g.add((ontology, DCTERMS.modified, Literal(request["modified"], datatype=XSD.dateTime)))
        if request.get("derivedFrom"):
            g.add((ontology, DCTERMS.source, URIRef(request["derivedFrom"])))
        case_annotations = {"evidence", "question", "domainEvidence", "rangeEvidence", "domainState", "rangeState"}
        for triple in list(g):
            subject, predicate, _ = triple
            if (str(predicate).removeprefix(str(semantic.WB)).lstrip("/") in case_annotations
                    or str(predicate).startswith(str(PROV))
                    or str(predicate).endswith(("/evidence", "#evidence", "/sourceQuote", "#sourceQuote", "/question", "#question"))):
                g.remove(triple)
            if predicate == RDF.type and str(subject).startswith("urn:smart-ontology:attachment:"):
                g.remove(triple)
        return dict(content=g.serialize(format=request["format"]))
    raise ValueError("未知的引擎操作")


try:
    request = json.load(sys.stdin)
    print(json.dumps({"result": run(request)}, ensure_ascii=False))
except Exception as error:
    failure = {"error": str(error)[-2000:]}
    diagnostics = getattr(error, "diagnostics", None)
    if isinstance(diagnostics, dict):
        failure["diagnostics"] = diagnostics
    print(json.dumps(failure, ensure_ascii=False))
    sys.exit(1)
