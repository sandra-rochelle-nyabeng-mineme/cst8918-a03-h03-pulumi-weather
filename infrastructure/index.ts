import * as pulumi from "@pulumi/pulumi";
import * as redis from "@pulumi/azure-native/redis";



import * as resources from "@pulumi/azure-native/resources";
import * as containerregistry from "@pulumi/azure-native/containerregistry";
import * as containerinstance from "@pulumi/azure-native/containerinstance";

import * as dockerBuild from "@pulumi/docker-build";

// -------------------------
// Load configuration
// -------------------------
const config = new pulumi.Config();



const appPath = config.require("appPath"); // expected: ../
const prefixName = config.require("prefixName"); // e.g. cst8918-a03-nyab0008
const imageName = prefixName;
const imageTag = config.require("imageTag"); // e.g. v0.1.0

// ACI does not support port mapping => must be the same
const containerPort = config.requireNumber("containerPort"); // 80
const publicPort = config.requireNumber("publicPort"); // 80

const cpu = config.requireNumber("cpu"); // 1
const memory = config.requireNumber("memory"); // 2



// NOTE: Part One (A03) uses plaintext secret per README.
// We'll secure it in H03.
//const WEATHER_API_KEY = config.get("WEATHER_API_KEY") ?? "<your-secret-key>";

// -------------------------
// Resource Group
// -------------------------
const resourceGroup = new resources.ResourceGroup(`${prefixName}-rg`);


// Create a managed Redis Cache
const redisCache = new redis.Redis(`${prefixName}-redis`, {
  name: `${prefixName}-weather-cache`,
  location: resourceGroup.location, // ou config.require("azure-native:location") si tu veux
  resourceGroupName: resourceGroup.name,
  enableNonSslPort: true,
  minimumTlsVersion: "1.2",
  redisConfiguration: {
    maxmemoryPolicy: "allkeys-lru",
  },
  sku: {
    name: "Basic",
    family: "C",
    capacity: 0,
  },
});


const redisAccessKey = redis
  .listRedisKeysOutput({
    name: redisCache.name,
    resourceGroupName: resourceGroup.name,
  })
  .apply((keys) => keys.primaryKey);

const redisConnectionString =
  pulumi.interpolate`rediss://:${redisAccessKey}@${redisCache.hostName}:${redisCache.sslPort}`;


// -------------------------
// Container Registry (ACR)
// -------------------------
// ACR resource name must be alphanumeric only (no hyphens)
const acrName = prefixName.replace(/[^a-zA-Z0-9]/g, "") + "acr";

const registry = new containerregistry.Registry(`${prefixName}ACR`, {
  resourceGroupName: resourceGroup.name,
  registryName: acrName,
  adminUserEnabled: true,
  sku: {
    name: containerregistry.SkuName.Basic,
  },
});

// Get the authentication credentials for the container registry.
const registryCredentials = containerregistry
  .listRegistryCredentialsOutput({
    resourceGroupName: resourceGroup.name,
    registryName: registry.name,
  })
  .apply((creds) => {
    return {
      username: creds.username!,
      password: creds.passwords![0].value!,
    };
  });

// -------------------------
// Build & push Docker image
// -------------------------
const image = new dockerBuild.Image(`${prefixName}-image`, {
  tags: [pulumi.interpolate`${registry.loginServer}/${imageName}:${imageTag}`],
  context: { location: appPath },
  dockerfile: { location: `${appPath}/Dockerfile` },
  //target: "production",
  // For speed/stability on Windows, build only amd64 (faster than multi-arch)
  platforms: ["linux/amd64"],
  push: true,
  registries: [
    {
      address: registry.loginServer,
      username: registryCredentials.username,
      password: registryCredentials.password,
    },
  ],
});

// -------------------------
// Azure Container Instances (ACI) - Container Group
// -------------------------
const containerGroup = new containerinstance.ContainerGroup(`${prefixName}-container-group`, {
  resourceGroupName: resourceGroup.name,
  osType: "linux",
  restartPolicy: "always",
  imageRegistryCredentials: [
    {
      server: registry.loginServer,
      username: registryCredentials.username,
      password: registryCredentials.password,
    },
  ],
  containers: [
    {
      name: imageName,
      image: image.ref,
      ports: [
        {
          port: containerPort,
          protocol: "tcp",
        },
      ],
      environmentVariables: [
        {
          name: "PORT",
          value: containerPort.toString(),
        },
        {
          name: "WEATHER_API_KEY",
          value: config.requireSecret("weatherApiKey"),
        },
        {
  name: "REDIS_URL",
  value: redisConnectionString,
},
      ],
      resources: {
        requests: {
          cpu: cpu,
          memoryInGB: memory,
        },
      },
    },
  ],
  ipAddress: {
    type: containerinstance.ContainerGroupIpAddressType.Public,
    dnsNameLabel: imageName, // must be globally unique per region
    ports: [
      {
        port: publicPort,
        protocol: "tcp",
      },
    ],
  },
});

// -------------------------
// Stack Outputs
// -------------------------
export const hostname = containerGroup.ipAddress.apply((addr) => addr!.fqdn!);
export const ip = containerGroup.ipAddress.apply((addr) => addr!.ip!);
export const url = containerGroup.ipAddress.apply(
  (addr) => `http://${addr!.fqdn!}:${publicPort}`,
);

// Optional: helpful outputs for debugging
export const acrServer = registry.loginServer;
export const imageRef = image.ref;
