FROM node:20-slim

RUN apt-get update && apt-get install -y \
    mupdf-tools \
    ghostscript \
    --no-install-recommends \
    && rm -rf /var/lib/apt/lists/*

# Verify tools installed
RUN mutool --version && gs --version

WORKDIR /app
COPY package*.json ./
RUN npm install --production
COPY . .

EXPOSE 10000
CMD ["node", "index.js"]
