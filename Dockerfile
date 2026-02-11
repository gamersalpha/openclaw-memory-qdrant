FROM node:22-alpine
WORKDIR /app
COPY memory-qdrant.js .
EXPOSE 3142
CMD ["node", "memory-qdrant.js", "serve"]
