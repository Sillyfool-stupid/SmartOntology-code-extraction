"""Run OntoGPT with process-local compatibility for the Workbench template."""
from pathlib import Path
from shutil import copyfile
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from urllib.parse import urlsplit

from ontogpt import templates
from ontogpt.cli import main
from ontogpt.clients import llm_client
from ontogpt.engines import spires_engine
from ontogpt.io import template_loader

# OntoGPT 1.2 still selects DISK, which newer LiteLLM removed. LOCAL has
# the same call interface and keeps this run's cache in the child process.
if not hasattr(llm_client.LiteLLMCacheType, "DISK"):
    llm_client.LiteLLMCacheType = SimpleNamespace(DISK=llm_client.LiteLLMCacheType.LOCAL)

complete = llm_client.completion


def complete_extraction(**kwargs):
    endpoint = urlsplit(kwargs.get("api_base") or "")
    model = kwargs.get("model", "").split("/")[-1]
    if endpoint.scheme == "https" and endpoint.hostname == "api.deepseek.com" and model.startswith("deepseek-"):
        kwargs["extra_body"] = {**(kwargs.get("extra_body") or {}), "thinking": {"type": "disabled"}}
    return complete(**kwargs)


extract_fields = spires_engine.SPIRESEngine._extract_from_text_to_dict


def extract_fields_or_name(engine, text, cls=None):
    view = engine.schemaview
    # The root extraction already asks for an exact source name. Classes
    # containing only that identifier have no fields left to extract.
    if cls and view and view.schema.name == "smart_ontology_extraction" and view.class_slots(cls.name) == ["name"]:
        return {} if spires_engine.is_null_like_value(text) else {"name": text.strip()}
    return extract_fields(engine, text, cls)


llm_client.completion = complete_extraction
spires_engine.SPIRESEngine._extract_from_text_to_dict = extract_fields_or_name

# OntoGPT 1.2 copies custom templates into its package before generating Python
# classes. Two Workbench runs both supply template.yaml, so give each CLI process
# its own template directory and keep its writes out of the installation.
with TemporaryDirectory(prefix="so-ontogpt-import-") as directory:
    root = Path(directory)
    local_templates = root / "templates"
    local_templates.mkdir()
    copyfile(template_loader.get_template_path("core"), local_templates / "core.yaml")
    template_loader.this_path = root / "io"
    templates.__path__.insert(0, str(local_templates))
    main()
