"""Observable, bounded OntoCast 0.9.2 map/reduce integration."""

import json
from pathlib import Path

from .model_options import rough_tokens, resolve


def install(profile):
    from importlib.metadata import version
    if version("ontocast") != "0.9.2":
        return
    from rdflib import Graph
    from .semantic import elements
    from ontocast.stategraph import node_factories, unit_pipeline, term_decisions
    from ontocast.agent.consolidate_ontology import format_term_block

    def emit(event):
        with Path("intermediates.jsonl").open("a", encoding="utf-8") as out:
            out.write(json.dumps(event, ensure_ascii=False) + "\n")

    def snapshot(graphs):
        graph = Graph()
        for source in graphs:
            for triple in source:
                graph.add(triple)
        return dict(ttl=graph.serialize(format="turtle"), elements=elements(graph), triples=len(graph))

    original_loop = node_factories.ontology_loop

    async def observed_loop(state, tools, context):
        unit = state.content_unit
        key = f"packet-{unit.index}"
        emit(dict(id=key, stage="local", status="running", index=unit.index, text=unit.text))
        try:
            result = await original_loop(state, tools, context)
            graphs = [result.build_delta().inserts]
            if result.fresh_ontology is not None:
                graphs.append(result.fresh_ontology.graph)
            emit(dict(id=key, stage="local", status=str(result.status.value), index=unit.index,
                      text=unit.text, error=result.failure_reason, **snapshot(graphs)))
            return result
        except Exception as error:
            emit(dict(id=key, stage="local", status="failed", index=unit.index, text=unit.text, error=str(error)))
            raise

    node_factories.ontology_loop = observed_loop
    unit_pipeline.ontology_loop = observed_loop
    original_decide = node_factories.decide_minted_terms

    async def observed_decide(state, tools, **kwargs):
        graphs = [kwargs["merged_inserts"], *(item.graph for item in kwargs["fresh_ontologies"])]
        before = snapshot(graphs)
        emit(dict(id="merge-before", stage="merge", status="running", title="合并前 · 局部图汇集", **before))
        try:
            await original_decide(state, tools, **kwargs)
        except Exception as error:
            emit(dict(id="merge-before", stage="merge", status="failed", title="合并前 · 局部图汇集",
                      error=str(error), **before))
            raise
        after = snapshot(graphs)
        emit(dict(id="merge-before", stage="merge", status="success", title="合并前 · 局部图汇集", **before))
        emit(dict(id="merge-after", stage="merge", status="success", title="合并后 · 决策已应用",
                  metrics=dict(state.ontology_reduce_metrics), **after))

    node_factories.decide_minted_terms = observed_decide
    original_consolidate = term_decisions.consolidate_terms
    batch_number = 0

    async def bounded_consolidate(state, tools, contexts, *, prefixes, batch_size, other_terms=""):
        nonlocal batch_number
        actions, failures = [], 0
        # The upstream function repeats the whole document's term index in every
        # call. Each context already carries its retrieved neighbours and evidence.
        # Send those only, and enforce a hard prompt limit at the LLM boundary.
        limit = min(12000, resolve(profile, "ontology_consolidation").get("input_tokens", 12000))
        batch, size = [], 0
        batches = []
        for context in contexts:
            cost = rough_tokens(format_term_block(context, prefixes))
            if batch and (size + cost > limit // 2 or len(batch) >= max(1, batch_size)):
                batches.append(batch)
                batch, size = [], 0
            batch.append(context)
            size += cost
        if batch:
            batches.append(batch)
        for batch in batches:
            batch_number += 1
            key = f"merge-batch-{batch_number}"
            details = dict(id=key, stage="decision", title=f"合并决策批次 {batch_number}",
                           terms=[context.iri for context in batch],
                           context="\n\n".join(format_term_block(context, prefixes) for context in batch),
                           inputLimit=limit, globalIndexIncluded=False)
            emit(dict(details, status="running"))
            try:
                decided, failed = await original_consolidate(state, tools, batch, prefixes=prefixes,
                                                            batch_size=len(batch), other_terms="")
                actions.extend(decided)
                failures += failed
                emit(dict(details, status="failed" if failed else "success",
                          actions=[action.model_dump(mode="json") for action in decided]))
                if failed:
                    raise ValueError("合并决策未完成，已保留局部 Schema；请检查本批上下文和预算后重试")
            except Exception as error:
                emit(dict(details, status="failed", error=str(error)))
                raise
        return actions, failures

    term_decisions.consolidate_terms = bounded_consolidate
    original_resolve = term_decisions.resolve_actions

    def observed_resolve(*args, **kwargs):
        decided, ignored = original_resolve(*args, **kwargs)
        emit(dict(id="merge-applied-decisions", stage="decision", status="success", title="最终生效决策（含默认处理）",
                  actions=[action.model_dump(mode="json") for action in decided.values()],
                  ignored=[list(item) for item in ignored]))
        return decided, ignored

    term_decisions.resolve_actions = observed_resolve
