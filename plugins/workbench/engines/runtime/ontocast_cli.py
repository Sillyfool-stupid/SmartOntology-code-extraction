"""Run the pinned OntoCast CLI with a narrowly scoped 0.9.2 compatibility fix."""

from importlib.metadata import version
import json
import os
from pathlib import Path


def install_compat():
    if version("ontocast") != "0.9.2":
        return
    from ontocast.tool.chunk import contents

    def entry_pages(text):
        # Mirrors OntoCast 0.9.2 contents._entry_pages, with an empty-row guard.
        # Runs after chunking too, where a valid input table may be split.
        pages = []
        lines = [
            line.strip()
            for line in contents.PLACEHOLDER.sub("", text).splitlines()
            if line.strip()
        ]
        index = 0
        while index < len(lines):
            if not lines[index].startswith("|"):
                pages.append(contents._line_page(lines[index]))
                index += 1
                continue
            table = []
            while index < len(lines) and lines[index].startswith("|"):
                table.append(lines[index])
                index += 1
            rows = [row for row in table if not contents._SEPARATOR_ROW.fullmatch(row)]
            row_pages = [contents._row_page(row) for row in rows]
            has_header = len(table) > 1 and bool(
                contents._SEPARATOR_ROW.fullmatch(table[1])
            )
            if has_header and row_pages and row_pages[0] is None:
                row_pages = [None] * len(rows)
            pages.extend(row_pages)
        return pages

    contents._entry_pages = entry_pages


def install_model_controls():
    from model_options import request_options, resolve, rough_tokens
    from ontocast.tool.llm import LLMTool, current_llm_phase
    from contextvars import ContextVar

    profile = json.loads(os.environ.get("WB_CAST_MODEL_OPTIONS", "{}"))
    # Keep the consolidation prompt bounded even when the document grows.
    profile.setdefault("stages", {}).setdefault("ontology_consolidation", {}).setdefault("input_tokens", 12000)
    manifest = Path("calls.jsonl")
    pending = {}
    spent = {}
    nested = ContextVar("wb_recording_call", default=False)
    invoke = LLMTool._invoke_cached
    call_number = 0

    async def controlled(tool, *args, **kwargs):
        nonlocal call_number
        if nested.get():
            return await invoke(tool, *args, **kwargs)
        phase = current_llm_phase() or "unlabeled"
        call_number += 1
        call_id = call_number
        config = resolve(profile, phase)
        token = nested.set(True)
        usage = {}
        finish = None
        sent = {}
        size = 0
        reservation = 0
        active = False
        error = None
        try:
            text = tool._prompt_to_string(args[0]) if args else ""
            size = rough_tokens(text)
            used_in, used_out = spent.get(phase, (0, 0))
            queued_in, queued_out = pending.get(phase, (0, 0))
            if config.get("input_tokens", float("inf")) < size:
                raise ValueError("阶段输入超过单次预算，请缩小材料或问题批次")
            if (
                config.get("total_input_tokens", float("inf"))
                < used_in + queued_in + size
            ):
                raise ValueError("阶段累计输入 token 预算已耗尽")
            remaining = config.get("total_output_tokens")
            if remaining is not None:
                remaining -= used_out + queued_out
                if queued_out and config.get("output_tokens", remaining) > remaining:
                    raise ValueError("阶段限额被在途请求占用，请降低并发或调整预算")
            context = config.get("context_tokens")
            if context is not None:
                room = context - size
                remaining = room if remaining is None else min(room, remaining)
            sent = request_options(config, remaining=remaining)
            reservation = sent.get("max_tokens", sent.get("max_completion_tokens", 0))
            pending[phase] = (queued_in + size, queued_out + reservation)
            active = True
            if sent:
                kwargs["extra_body"] = kwargs.get("extra_body", {}) | sent
            response = await invoke(tool, *args, **kwargs)
            usage = response.usage_metadata or {}
            finish = response.response_metadata.get("finish_reason")
            if finish in ("length", "max_tokens"):
                raise ValueError(
                    f"{phase} 的模型输出达到生成上限，请调整推理额度或拆分请求"
                )
            return response
        except Exception as exc:
            error = type(exc).__name__
            raise
        finally:
            if active:
                queued_in, queued_out = pending[phase]
                pending[phase] = (queued_in - size, queued_out - reservation)
                used_in, used_out = spent.get(phase, (0, 0))
                spent[phase] = (
                    used_in + usage.get("input_tokens", size),
                    used_out + usage.get("output_tokens", reservation if error else 0),
                )
            with manifest.open("a", encoding="utf-8") as out:
                out.write(
                    json.dumps(
                        dict(
                            phase=phase,
                            parameters=sent,
                            usage=usage,
                            estimated_input=size,
                            finish_reason=finish,
                            error=error,
                        ),
                        ensure_ascii=False,
                    )
                    + "\n"
                )
            if phase == "ontology_consolidation":
                with Path("intermediates.jsonl").open("a", encoding="utf-8") as out:
                    out.write(json.dumps(dict(id=f"merge-call-{call_id}", stage="usage",
                        title=f"合并模型调用 {call_id} · Token 与参数", status="failed" if error else "success",
                        metrics=dict(estimated_input=size, usage=usage, parameters=sent, finish_reason=finish, error=error)),
                        ensure_ascii=False) + "\n")
            nested.reset(token)

    LLMTool._invoke_cached = controlled


if __name__ == "__main__":
    install_compat()
    install_model_controls()
    import sys
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    from runtime.intermediates import install
    install(json.loads(os.environ.get("WB_CAST_MODEL_OPTIONS", "{}")))
    from ontocast.cli._entry import ontocast

    ontocast()
