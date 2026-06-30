FROM node:20-slim

RUN apt-get update && apt-get install -y \
    mupdf-tools \
    ghostscript \
    --no-install-recommends \
    && rm -rf /var/lib/apt/lists/*

# Verify tools installed — use `which` instead of --version
# since mutool --version exits non-zero on some builds
RUN which mutool && which gs && echo "Tools verified: mutool=$(which mutool) gs=$(which gs)"

WORKDIR /app
COPY package*.json ./
RUN npm install --production
COPY . .

EXPOSE 10000
CMD ["node", "index.js"]
