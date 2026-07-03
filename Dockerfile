FROM node:20-slim

# Install LibreOffice + Ghostscript + Poppler utils
RUN apt-get update && apt-get install -y \
    libreoffice \
    ghostscript \
    poppler-utils \
    fonts-liberation \
    fonts-dejavu \
    python3 \
    python3-pip \
    --no-install-recommends \
    && rm -rf /var/lib/apt/lists/*

# PyMuPDF for font-preserving text redaction/replacement
RUN pip3 install --no-cache-dir --break-system-packages pymupdf

# Verify
RUN which soffice && which gs && python3 -c "import fitz; print('PyMuPDF OK', fitz.__version__)"

WORKDIR /app
COPY package*.json ./
RUN npm install --production
COPY . .

EXPOSE 10000
CMD ["node", "index.js"]
