from importlib.metadata import version
from pathlib import Path
from tempfile import TemporaryDirectory
import re

from rdflib import Graph, Literal, URIRef
from runtime import semantic
from runtime.material_text import source_anchor


TERM = re.compile(r"[A-Za-z][A-Za-z0-9_]{0,79}\Z")


def generate(request):
    from semantica.ontology import OntologyGenerator, OWLGenerator

    records = request["records"]
    ids = {item["id"] for item in records}
    source = request["network"]
    entities = {}
    references = {}

    def collect(label, item):
        evidence = item.get("evidence")
        valid = {ref for ref in evidence if isinstance(ref, str) and ref in ids} if isinstance(evidence, list) else set()
        if valid:
            references.setdefault(label.casefold(), set()).update(valid)

    for item in source["entities"]:
        key, label, name = item.get("id"), item.get("type"), item.get("name")
        if isinstance(key, str) and isinstance(name, str) and isinstance(label, str) and TERM.fullmatch(label):
            entities[key] = dict(id=key[:160], name=name[:300], type=label)
            collect(label, item)
    relationships = []
    for item in source["relationships"]:
        label, a, b = item.get("type"), item.get("source"), item.get("target")
        if isinstance(label, str) and TERM.fullmatch(label) and isinstance(a, str) and isinstance(b, str) and a in entities and b in entities:
            relationships.append(dict(source=entities[a]["id"], target=entities[b]["id"], type=label))
            collect(label, item)
    if not entities:
        raise ValueError("语义网络没有可用的实体类型")
    engine = OntologyGenerator(base_uri="https://smart-ontology.invalid/semantica/", min_occurrences=1)
    ontology = engine.generate_ontology(dict(entities=list(entities.values()), relationships=relationships), min_occurrences=1)
    with TemporaryDirectory(prefix="so-semantica-") as directory:
        path = Path(directory) / "candidate.ttl"
        OWLGenerator().export_owl(ontology, path, format="turtle")
        graph = Graph().parse(path, format="turtle")
    if not semantic.elements(graph):
        raise ValueError("Semantica 没有生成命名类或关系")
    for item in semantic.elements(graph):
        short = re.split(r"[/#]", item["id"])[-1].casefold()
        for ref in references.get(short, references.get(item["label"].casefold(), ())):
            graph.add((URIRef(item["id"]), semantic.WB.evidence, Literal(ref)))
    anchors = [source_anchor(row) for row in records]
    return dict(ttl=graph.serialize(format="turtle"), elements=semantic.elements(graph), anchors=anchors,
                raw=dict(network=source, version=version("semantica")))
