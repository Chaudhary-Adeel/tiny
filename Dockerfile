# tiny-harness in a container: the agent's commands can reach only the mounted project, not your machine.
# No browser inside, so `tiny browse` is unavailable here.
FROM node:24-slim
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/tiny-harness
COPY package.json tsconfig.json ./
COPY src ./src
# install builds dist/ (prepare), then the build tools go
RUN npm install --no-audit --no-fund && npm prune --omit=dev && npm link
ENTRYPOINT ["tiny"]
