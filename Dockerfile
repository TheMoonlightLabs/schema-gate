FROM node:22-alpine

WORKDIR /app
COPY package.json LICENSE README.md ./
COPY src/ ./src/

RUN chmod +x /app/src/cli.mjs && ln -s /app/src/cli.mjs /usr/local/bin/schema-gate

ENTRYPOINT ["schema-gate"]
CMD ["--help"]
