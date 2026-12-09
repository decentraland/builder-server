ARG RUN

FROM node:24.24.0-alpine3.24@sha256:ca432ab40b76bd9b0eea79d467497eae852f8f9f64c6710e1eb299a648aa9728 AS builder

WORKDIR /app

# The catalyst client lib is using a dependency installed by using git
RUN apk update
RUN apk add git python3 build-base

COPY package.json /app/package.json
COPY package-lock.json /app/package-lock.json
COPY tsconfig.json /app/tsconfig.json

RUN npm install

COPY . /app

RUN npm run build

FROM node:24.24.0-alpine3.24@sha256:ca432ab40b76bd9b0eea79d467497eae852f8f9f64c6710e1eb299a648aa9728

WORKDIR /app

COPY --from=builder /app /app

ENTRYPOINT [ "./entrypoint.sh" ]
