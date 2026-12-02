**Automatic builds (GitHub Actions)**

`.github/workflows/docker.yml` builds linux/amd64, linux/arm64 and linux/arm/v7 on every push:

- `master` -> `fjgalesloot/roon-extension-mqtt:latest` and `:<version>`
- `development` -> `fjgalesloot/roon-extension-mqtt:beta`, `:<version>-beta` and `:development`
- pull requests (and manual runs on other branches) are built but not pushed

`<version>` comes from package.json. The workflow needs the repository secrets `DOCKERHUB_USERNAME` and `DOCKERHUB_TOKEN` (a Docker Hub access token with Read & Write access).

**Manual builds (fallback)**

Development
`docker buildx build --platform linux/amd64,linux/arm64,linux/arm/v7 --tag fjgalesloot/roon-extension-mqtt:development --push .`

Beta
`docker buildx build --platform linux/amd64,linux/arm64,linux/arm/v7 --tag fjgalesloot/roon-extension-mqtt:beta --tag fjgalesloot/roon-extension-mqtt:2.4.0-beta --push .`

Latest
`docker buildx build --platform linux/amd64,linux/arm64,linux/arm/v7 --tag fjgalesloot/roon-extension-mqtt:latest --tag fjgalesloot/roon-extension-mqtt:2.4.0 --push .`
