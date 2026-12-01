# syntax=docker/dockerfile:1
FROM node:24.18.0-bookworm-slim AS node-deps
WORKDIR /opt/smart-ontology
COPY package.json package-lock.json ./
COPY plugins/brand/package.json plugins/brand/package.json
COPY plugins/workbench/package.json plugins/workbench/package.json
COPY plugins/code-extraction/package.json plugins/code-extraction/package.json
RUN --mount=type=cache,target=/root/.npm npm ci --ignore-scripts --no-audit --no-fund

FROM python:3.12-slim-bookworm AS python-build
COPY --from=ghcr.io/astral-sh/uv:0.11.1 /uv /usr/local/bin/uv
ENV UV_LINK_MODE=copy

FROM python-build AS ontology-deps
COPY plugins/workbench/engines/requirements.lock /tmp/requirements.lock
RUN --mount=type=cache,target=/root/.cache/uv \
    uv venv /opt/smart-ontology/.venv && \
    uv pip sync --python /opt/smart-ontology/.venv/bin/python /tmp/requirements.lock

FROM python-build AS additional-deps
COPY deploy/linux-amd64/requirements-engines.txt /tmp/requirements-engines.txt
RUN --mount=type=cache,target=/root/.cache/uv \
    uv venv /opt/engine-venv && \
    uv pip install --no-cache --python /opt/engine-venv/bin/python -r /tmp/requirements-engines.txt

FROM python:3.12-slim-bookworm
RUN groupadd --gid 10001 smart-ontology \
    && useradd --uid 10001 --gid 10001 --home-dir /var/lib/smart-ontology --no-create-home --shell /usr/sbin/nologin smart-ontology \
    && install -d -m 0700 -o 10001 -g 10001 /var/lib/smart-ontology /var/lib/smart-ontology/workspace
WORKDIR /opt/smart-ontology
COPY --from=node-deps /usr/local/bin/node /usr/local/bin/node
COPY --from=node-deps /opt/smart-ontology/node_modules ./node_modules
COPY --from=ontology-deps /opt/smart-ontology/.venv ./.venv
COPY --from=additional-deps /opt/engine-venv /opt/engine-venv
COPY package.json cordis.patch.yml ./
COPY plugins/ ./plugins/
COPY scripts/start.mjs ./scripts/start.mjs
COPY deploy/linux-amd64/cordis.patch.yml ./deploy/linux-amd64/cordis.patch.yml
COPY deploy/docker/entrypoint.sh ./deploy/docker/entrypoint.sh
RUN sed -i 's/\r$//' deploy/docker/entrypoint.sh
ENV HOME=/var/lib/smart-ontology \
    DSH_HOME=/var/lib/smart-ontology \
    SMART_ONTOLOGY_DEPLOYMENT_PATCH=deploy/linux-amd64/cordis.patch.yml \
    SMART_ONTOLOGY_ONTOGPT_PYTHON=/opt/engine-venv/bin/python \
    SMART_ONTOLOGY_SEMANTICA_PYTHON=/opt/engine-venv/bin/python \
    PYTHONDONTWRITEBYTECODE=1
USER 10001:10001
EXPOSE 3081
HEALTHCHECK --interval=20s --timeout=5s --start-period=30s \
    CMD ["/bin/sh", "deploy/docker/entrypoint.sh", "--healthcheck"]
ENTRYPOINT ["/bin/sh", "deploy/docker/entrypoint.sh"]
