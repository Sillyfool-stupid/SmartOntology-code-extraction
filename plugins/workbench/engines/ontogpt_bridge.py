"""Map named OWL classes and named property ranges to an OntoGPT LinkML template."""
from hashlib import sha256
from importlib.metadata import version
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory

from rdflib import Graph, Literal, RDF, URIRef, XSD
from runtime import semantic
from runtime.material_text import source_anchor


DATATYPES = {
    str(XSD.string): ("string", XSD.string), str(XSD.integer): ("integer", XSD.integer),
    str(XSD.int): ("integer", XSD.int), str(XSD.decimal): ("decimal", XSD.decimal),
    str(XSD.float): ("float", XSD.float), str(XSD.double): ("double", XSD.double),
    str(XSD.boolean): ("boolean", XSD.boolean), str(XSD.date): ("date", XSD.date),
    str(XSD.dateTime): ("datetime", XSD.dateTime),
}


def compile_linkml(ttl, questions):
    elements = semantic.elements(semantic.graph(ttl))
    classes = [item for item in elements if item["kind"] == "class"]
    properties = [item for item in elements if item["kind"] in ("relation", "field")]
    if not classes or len(classes) > 60 or len(properties) > 180:
        raise ValueError("OntoGPT 需要 1 至 60 个命名类且不超过 180 个命名属性")
    aliases = {item["id"]: f"Term{index}" for index, item in enumerate(classes, 1)}
    schema = dict(id="https://smart-ontology.invalid/linkml/", name="smart_ontology_extraction",
                  prefixes={"so": "https://smart-ontology.invalid/linkml/", "linkml": "https://w3id.org/linkml/"},
                  default_prefix="so", imports=["linkml:types"], classes={})
    schema["classes"]["Document"] = dict(tree_root=True, description=questions[:3000], attributes={})
    by_slot = {}
    for index, item in enumerate(classes, 1):
        class_name = aliases[item["id"]]
        slot = f"entities_{index}"
        label = item["label"]
        details = item["definition"] or label
        attrs = {"name": dict(range="string", identifier=True, description="The exact name of this instance in the source text.")}
        mappings = {}
        for number, prop in enumerate(properties, 1):
            if prop["domain_values"] != [item["id"]] or len(prop["range_values"]) > 1 or prop["complex_fields"]:
                continue
            field = f"property_{number}"
            target = next(iter(prop["range_values"]), "")
            if prop["kind"] == "relation" and target not in aliases:
                continue
            if prop["kind"] == "field" and target and target not in DATATYPES:
                continue
            description = f"{prop['label']}. {prop['definition']} Use only values supported by this excerpt."
            attrs[field] = dict(
                range=DATATYPES.get(target, ("string", None))[0], slot_uri=prop["id"],
                multivalued=True, description=description,
            )
            mappings[field] = (prop, target)
        schema["classes"][class_name] = dict(class_uri=item["id"], description=details, attributes=attrs)
        schema["classes"]["Document"]["attributes"][slot] = dict(range=class_name, multivalued=True,
            inlined=True, inlined_as_list=True, description=f"{label}. {details}. List only names clearly present in the excerpt.")
        by_slot[slot] = (item, mappings)
    return schema, by_slot


def values(value):
    if isinstance(value, list):
        return value
    if isinstance(value, dict) and any(isinstance(item, dict) for item in value.values()):
        return [{"name": key, **item} for key, item in value.items() if isinstance(item, dict)]
    return [] if value is None else [value]


def name_of(value):
    if isinstance(value, dict):
        value = value.get("name") or value.get("label")
    return str(value).strip()[:1000] if isinstance(value, (str, int, float)) else ""


def extract(request, records):
    template, groups = compile_linkml(request["ttl"], request["questions"])
    if len(records) > 12:
        raise ValueError("OntoGPT 首版每次处理最多 12 段，请缩小选中材料范围")
    model = os.environ["SMART_ONTOLOGY_MODEL_NAME"]
    url = os.environ["SMART_ONTOLOGY_MODEL_URL"]
    env = {**os.environ, "OPENAI_API_KEY": os.environ.get("SMART_ONTOLOGY_MODEL_KEY") or "local",
           "LITELLM_LOCAL_MODEL_COST_MAP": "True", "LITELLM_TELEMETRY": "False"}
    engine = Path(__file__).with_name("ontogpt_cli.py")
    graph = Graph()
    evidence = {}
    raw = []
    names = {}
    labels = {}

    def node(class_id, name, anchor):
        seed = "\0".join((anchor, class_id, name))
        return URIRef("urn:smart-ontology:ontogpt:" + sha256(seed.encode()).hexdigest())

    def add(triple, anchor):
        graph.add(triple)
        evidence.setdefault(triple, set()).add(anchor)

    with TemporaryDirectory(prefix="so-ontogpt-") as directory:
        root = Path(directory)
        env["PYSTOW_HOME"] = str(root / "pystow")
        template_path = root / "template.yaml"
        template_path.write_text(json.dumps(template, ensure_ascii=False), encoding="utf-8")
        for index, record in enumerate(records):
            material = root / f"source-{index}.txt"
            output = root / f"result-{index}.json"
            material.write_text(record["text"], encoding="utf-8")
            try:
                process = subprocess.run(
                    [sys.executable, str(engine), "extract", "-t", str(template_path), "-i", str(material), "-m", f"openai/{model}",
                     "--model-provider", "openai", "--api-base", url, "--no-validate-terms", "--output-format", "json", "-o", str(output)],
                    capture_output=True, text=True, cwd=directory, env=env, timeout=150,
                )
            except subprocess.TimeoutExpired as error:
                raise ValueError(f"OntoGPT 抽取超时（150 秒） · {record['locator']}") from error
            if process.returncode or not output.is_file():
                raise ValueError("OntoGPT 运行失败：" + (process.stderr or process.stdout)[-1500:])
            result = json.loads(output.read_text(encoding="utf-8"))
            raw.append(dict(anchor=record["id"], result=result))
            result = result.get("extracted_object", {})
            names.clear()
            anchor = record["id"]
            for slot, (class_type, _props) in groups.items():
                for item in values(result.get(slot)):
                    name = name_of(item)
                    if not name:
                        continue
                    ident = node(class_type["id"], name, anchor)
                    names[(class_type["id"], name)] = ident
                    labels[ident] = name
                    add((ident, RDF.type, URIRef(class_type["id"])), anchor)
            for slot, (class_type, props) in groups.items():
                for item in values(result.get(slot)):
                    if not isinstance(item, dict):
                        continue
                    ident = names.get((class_type["id"], name_of(item)))
                    if ident is None:
                        continue
                    for field, (prop, target) in props.items():
                        for value in values(item.get(field)):
                            if prop["kind"] == "relation":
                                term = names.get((target, name_of(value)))
                            else:
                                _, datatype = DATATYPES.get(target, ("string", None))
                                term = Literal(value, datatype=datatype) if isinstance(value, (str, int, float, bool)) else None
                                if term is not None and term.ill_typed:
                                    term = None
                            if term is not None:
                                add((ident, URIRef(prop["id"]), term), anchor)
    if not graph:
        raise ValueError("OntoGPT 未生成可映射到定稿 Schema 的实例")
    facts = [dict(row=[term.n3() for term in triple], evidence=sorted(evidence[triple]), schemaBound=True,
                  subjectLabel=labels.get(triple[0]), objectLabel=labels.get(triple[2]),
                  conflict=triple[1] != RDF.type and len(set(graph.objects(triple[0], triple[1]))) > 1)
             for triple in sorted(graph, key=lambda row: tuple(term.n3() for term in row))]
    anchors = [source_anchor(row) for row in records]
    return dict(ttl=graph.serialize(format="turtle"), facts=facts, anchors=anchors,
                raw=dict(template=template, responses=raw, version=version("ontogpt")))
