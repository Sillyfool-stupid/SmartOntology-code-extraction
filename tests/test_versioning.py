"""Versioned ontology and SKOS export checks."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "plugins/workbench/engines"))


class VersioningTest(unittest.TestCase):
    def test_freeze_keeps_series_and_release_identifiers_separate(self):
        from rdflib import Graph, URIRef
        from rdflib.namespace import DCTERMS, OWL
        from runtime import semantic

        ttl = """
        @prefix owl: <http://www.w3.org/2002/07/owl#> .
        @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
        <urn:legacy:ontology> a owl:Ontology .
        <urn:test:A> a owl:Class ; rdfs:label "A" .
        """
        series = "https://example.test/schema-series/case-1"
        release = f"{series}/1.1.0"
        frozen = semantic.freeze(ttl, series, release, "1.1.0", f"{series}/1.0.0",
                                 "backwardCompatible", "2026-12-02T00:00:00Z",
                                 "2026-12-02T01:00:00Z")
        graph = Graph().parse(data=frozen, format="turtle")
        ontology = URIRef(series)
        self.assertEqual(graph.value(ontology, OWL.versionIRI), URIRef(release))
        self.assertEqual(str(graph.value(ontology, OWL.versionInfo)), "1.1.0")
        self.assertEqual(graph.value(ontology, OWL.priorVersion), URIRef(f"{series}/1.0.0"))
        self.assertEqual(graph.value(ontology, OWL.backwardCompatibleWith), URIRef(f"{series}/1.0.0"))
        self.assertEqual(graph.value(URIRef(release), DCTERMS.isVersionOf), ontology)
        self.assertNotEqual(graph.value(ontology, OWL.versionIRI), ontology)

    def test_skos_concepts_keep_stable_identifiers_when_order_changes(self):
        from rdflib import Graph
        from rdflib.namespace import SKOS
        from semantic_assets import write_skos

        first = {"id": "glossary-1", "kind": "glossary", "title": "Terms", "content": {"terms": [
            {"label": "Chamber", "language": "en", "definition": "Vacuum chamber",
             "aliases": ["Process chamber"], "schemaTerm": "urn:test:Chamber"},
            {"label": "Wafer", "language": "en", "definition": "Semiconductor wafer",
             "aliases": [], "schemaTerm": "urn:test:Wafer"},
        ]}}
        second = {**first, "content": {"terms": list(reversed(first["content"]["terms"]))}}
        graphs = []
        for index, asset in enumerate((first, second)):
            graph = Graph()
            write_skos(graph, "https://example.test/schema-series/case-1",
                       f"https://example.test/schema-series/case-1/1.0.{index}", "1.0.0",
                       [asset], "2026-12-02T00:00:00Z", "2026-12-02T00:00:00Z")
            graphs.append(graph)
        first_concepts = {str(node) for node in graphs[0].subjects(SKOS.prefLabel, None)}
        second_concepts = {str(node) for node in graphs[1].subjects(SKOS.prefLabel, None)}
        self.assertEqual(first_concepts, second_concepts)


if __name__ == "__main__":
    unittest.main()
