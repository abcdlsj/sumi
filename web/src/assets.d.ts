declare module "*.woff2?url" {
  const url: string;
  export default url;
}

declare module "*.sh?raw" {
  const script: string;
  export default script;
}
