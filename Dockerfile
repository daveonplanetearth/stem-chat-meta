# Runs the florist WhatsApp demo on any host that supports Docker (Railway, Fly.io, Render and others).
# Settings come from the host's environment variables, not a .env file.
FROM node:22-slim

WORKDIR /app
COPY . .

# The database and edited settings live here; mount a persistent volume at /app/data.
ENV NODE_ENV=production \
    DB_PATH=/app/data/florist.db \
    SETTINGS_PATH=/app/data/settings.json \
    PORT=3000
RUN mkdir -p /app/data

EXPOSE 3000
CMD ["node", "--disable-warning=ExperimentalWarning", "server.js"]
