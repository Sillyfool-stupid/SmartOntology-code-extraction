"""Run with the pinned engine venv: python -m unittest discover -s tests -p test_*.py."""
import asyncio
import json
import os
from pathlib import Path
import sys
import tempfile
import contextlib
import io
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "plugins/workbench/engines"))


class IntermediateTest(unittest.TestCase):
    def test_local_graphs_and_budgeted_decisions(self):
        from rdflib import URIRef, RDF, OWL
        from ontocast.onto.rdfgraph import RDFGraph
        from ontocast.onto.enum import Status
        from ontocast.stategraph import node_factories, term_decisions
        from ontocast.agent.consolidate_ontology import TermContext
        from ontocast.onto.model import OntologyTermAction
        from runtime.intermediates import install

        graph = RDFGraph()
        graph.add((URIRef("urn:test:Step"), RDF.type, OWL.Class))
        unit = SimpleNamespace(index=0, text="[anchor-1] 原始证据")
        result = SimpleNamespace(content_unit=unit, status=Status.SUCCESS, failure_reason=None,
                                 fresh_ontology=None, build_delta=lambda: SimpleNamespace(inserts=graph))
        calls = []
        async def decide(state, tools, **kwargs):
            kwargs["merged_inserts"].add((URIRef("urn:test:AfterMerge"), RDF.type, OWL.Class))
        async def loop(*args):
            return result
        async def consolidate(state, tools, batch, **kwargs):
            calls.append((batch, kwargs))
            return [OntologyTermAction(term=item.iri, action="keep") for item in batch], 0
        contexts = []
        for index in range(5):
            item = TermContext(f"urn:test:Term{index}", "class")
            item.definition = "定义" * 250
            item.nearest = [("urn:test:Neighbour", "variant")]
            contexts.append(item)
        initial = Path.cwd()
        with tempfile.TemporaryDirectory() as temp, patch.object(node_factories, "ontology_loop", loop), \
                patch.object(term_decisions, "consolidate_terms", consolidate), \
                patch.object(node_factories, "decide_minted_terms", decide):
            try:
                os.chdir(temp)
                install({"stages": {"ontology_consolidation": {"input_tokens": 2400}}})
                asyncio.run(node_factories.ontology_loop(result, None, None))
                actions, failed = asyncio.run(term_decisions.consolidate_terms(None, None, contexts,
                    prefixes={}, batch_size=100, other_terms="GLOBAL INDEX " * 10000))
                asyncio.run(node_factories.decide_minted_terms(SimpleNamespace(ontology_reduce_metrics={}), None,
                    merged_inserts=graph, fresh_ontologies=[]))
                events = [json.loads(line) for line in Path("intermediates.jsonl").read_text(encoding="utf-8").splitlines()]
            finally:
                os.chdir(initial)
        self.assertEqual(events[0]["status"], "running")
        self.assertEqual(events[1]["elements"][0]["id"], "urn:test:Step")
        self.assertEqual(events[1]["text"], unit.text)
        self.assertGreater(len(calls), 1)
        self.assertEqual(sum(len(batch) for batch, _ in calls), 5)
        self.assertTrue(all(options["other_terms"] == "" for _, options in calls))
        self.assertEqual(len(actions), 5)
        self.assertEqual(failed, 0)
        self.assertIn("Neighbour", next(event["context"] for event in events if event["stage"] == "decision"))
        self.assertEqual(events[-1]["id"], "merge-after")
        self.assertEqual(events[-1]["triples"], 2)
        self.assertNotIn("GLOBAL INDEX", json.dumps(events))

    def test_subprocess_forwards_checkpoints_before_returning(self):
        from runtime.adapters import stream_cast
        with tempfile.TemporaryDirectory() as temp:
            home = Path(temp)
            script = (
                "import json; from pathlib import Path; "
                "Path('intermediates.jsonl').write_text(json.dumps(dict(id='packet-0', stage='local', "
                "text='[anchor-1] evidence', status='success')) + '\\n', encoding='utf-8'); "
                "print('CLI finished')"
            )
            output = io.StringIO()
            # Document ingestion imports POSIX OCR locking on this Windows test
            # host; exercise transport with the same lightweight anchor shape.
            anchors = SimpleNamespace(source_anchor=lambda record: {key: value for key, value in record.items() if key != "text"})
            with contextlib.redirect_stdout(output), patch.dict(sys.modules, {"runtime.material_text": anchors}):
                result = stream_cast([sys.executable, "-c", script], home, os.environ.copy(),
                    [{"id": "anchor-1", "text": "原文", "materialId": "material-1", "locator": "第 1 页", "page": 1}])
        self.assertEqual(result.returncode, 0)
        event = json.loads(output.getvalue())["progress"]
        self.assertEqual(event["anchors"][0]["materialId"], "material-1")
        self.assertEqual(event["anchors"][0]["page"], 1)


if __name__ == "__main__":
    unittest.main()
