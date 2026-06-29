FROM node:20-slim

# Install MuPDF tools + Ghostscript
RUN apt-get update && apt-get install -y \
    mupdf-tools \
    ghostscript \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package*.json ./
RUN npm install --production
COPY . .

EXPOSE 3001
CMD ["node", "index.js"]
