FROM node:24.24.0 AS build-base

WORKDIR /batcher

COPY package.json yarn.lock /batcher/

RUN yarn install --frozen-lockfile

#--------------------------------------------------------------

FROM node:24.24.0
WORKDIR /batcher

COPY --from=build-base /batcher/node_modules/ /batcher/node_modules/
COPY package.json /batcher
COPY tsconfig.json /batcher
COPY src /batcher/src

RUN yarn build

EXPOSE 9229 3000

ENTRYPOINT [ "yarn", "run", "start" ]
