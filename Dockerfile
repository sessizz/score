# Lightweight Node.js Alpine Container for Google Cloud Run + Neon
FROM node:22-alpine

WORKDIR /app

ENV NODE_ENV=production
ENV PORT=8080

# Install production dependencies
COPY --chown=node:node package.json package-lock.json ./
RUN npm ci --omit=dev

# Copy application files
COPY --chown=node:node src/ ./src/

USER node

EXPOSE 8080

CMD ["node", "--no-warnings", "src/server.js"]
