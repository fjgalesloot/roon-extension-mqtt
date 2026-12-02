# Node 22 LTS on Debian 12 (bookworm): the newest official Node image that still ships linux/arm/v7.
# Node 22 is supported until April 2027; when arm/v7 can be dropped, move to node:lts-trixie-slim.
FROM node:22-bookworm-slim
ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update \
  && apt-get -y upgrade \
  && apt-get install -qqy --no-install-recommends bash ca-certificates git \
  && apt-get autoremove -y && apt-get clean \
  && rm -rf /var/lib/apt/lists/* /tmp/* /var/tmp/*

# Create app directory
RUN mkdir -p /usr/src/app/config
WORKDIR /usr/src/app

# Install app dependencies
# A wildcard is used to ensure both package.json AND package-lock.json are copied
# where available (npm@5+)
COPY package*.json /usr/src/app/

RUN npm install
# If you are building your code for production
# RUN npm ci --only=production

# Bundle app source
COPY . /usr/src/app
RUN ln -sf /usr/src/app/config/config.json /usr/src/app/config.json
CMD ["/bin/bash","run.sh"]
