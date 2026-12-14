# Shell-only reference harnesses (Codex, mini-swe-agent). Only the run's worktree is mounted;
# the container never holds the real OpenRouter key (only a per-run proxy token).
FROM node:24-bookworm-slim
RUN apt-get update -q && apt-get install -y -q --no-install-recommends \
      git ripgrep python3 python3-venv ca-certificates jq \
    && rm -rf /var/lib/apt/lists/*
RUN npm install -g @openai/codex@0.177.3 && npm cache clean --force
RUN python3 -m venv /opt/mini && /opt/mini/bin/pip install --no-cache-dir mini-swe-agent==2.4.6
ENV PATH="/opt/mini/bin:$PATH" HOME=/home/bench MSWEA_CONFIGURED=true
RUN mkdir -p /home/bench && chmod 777 /home/bench
WORKDIR /work
