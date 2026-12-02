"""Schema endpoint review behavior."""

from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "plugins/workbench/engines"))


class SchemaTypingTest(unittest.TestCase):
    def test_unavailable_review_keeps_existing_endpoints_without_marking_pending(self):
        from rdflib import Graph, URIRef
        from rdflib.namespace import RDFS
        from runtime import semantic
        from schema_typing import review_typing

        ttl = """
        @prefix owl: <http://www.w3.org/2002/07/owl#> .
        @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
        <urn:test:Customer> a owl:Class .
        <urn:test:Order> a owl:Class .
        <urn:test:createdBy> a owl:ObjectProperty ;
          rdfs:domain <urn:test:Order> ;
          rdfs:range <urn:test:Customer> .
        """
        graph = Graph().parse(data=ttl, format="turtle")
        records = [{"id": "A1", "locator": "paragraph 1", "text": "Order created by Customer"}]
        with patch("schema_typing.adapters.chat", side_effect=ValueError("model unavailable")):
            review_typing(graph, records, [{"id": "Q1", "text": "Who created the order?"}], {})

        subject = URIRef("urn:test:createdBy")
        self.assertEqual(graph.value(subject, RDFS.domain), URIRef("urn:test:Order"))
        self.assertEqual(graph.value(subject, RDFS.range), URIRef("urn:test:Customer"))
        self.assertEqual(list(graph.objects(subject, semantic.WB.domainState)), [])
        self.assertEqual(list(graph.objects(subject, semantic.WB.rangeState)), [])


if __name__ == "__main__":
    unittest.main()
