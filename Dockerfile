FROM node:20-slim

# Install LibreOffice + Ghostscript + Poppler utils
RUN apt-get update && apt-get install -y \
    libreoffice \
    ghostscript \
    poppler-utils \
    fonts-liberation \
    fonts-dejavu \
    --no-install-recommends \
    && rm -rf /var/lib/apt/lists/*

# Verify
RUN which soffice && which gs && echo "Tools OK"

WORKDIR /app
COPY package*.json ./
RUN npm install --production
COPY . .

EXPOSE 10000
CMD ["node", "index.js"]
