**Development**
`docker buildx build --platform linux/amd64,linux/arm64,linux/arm/v7 --tag fjgalesloot/roon-extension-mqtt:development --push .`

**Beta**
`docker buildx build --platform linux/amd64,linux/arm64,linux/arm/v7 --tag fjgalesloot/roon-extension-mqtt:beta --tag fjgalesloot/roon-extension-mqtt:2.4.0-beta --push .`

**Latest**
`docker buildx build --platform linux/amd64,linux/arm64,linux/arm/v7 --tag fjgalesloot/roon-extension-mqtt:latest --tag fjgalesloot/roon-extension-mqtt:2.4.0 --push .`

