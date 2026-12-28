/** Names that tie the extension, the native messaging host and the npm package together. */

/** Name of the npm package, which is also the name of its command. */
export const PACKAGE_NAME = 'mcp-chrome-pro';

/** Native messaging host name; different from the old mcp-chrome bridge so both can be installed. */
export const HOST_NAME = 'com.mcp_chrome_pro.bridge';

/** Public key that fixes the extension id for unpacked installs. Never put a private key here. */
export const EXTENSION_PUBLIC_KEY =
  'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAxhKX9JISjJv/KNvivfUv8OwKSrgZ2vpCeNC5p8LuhBSQQpk0fSrSU6TSGoxRMW9god6Xw1bT/LCo7lZczTF1ioPGHT8w8ToTmqRFQ+tQtdKGGoUP7O45otu1NOwh8Or9YH2ikd0MWeRWhN/Qszm6xqpWvO1jr0SURbeF25IF383wtkvuH9w5bPy7xD3X1bZdVoZ5GBrmd8oZoCO3yU7aMCgltzNWdbWSMACjuPDGGcdUp2o1tgNJ0sAaQn5qoXMdCx7UrpjDtCIYR2CCyUFDSFxEKX67jQ29nhilY/P0fqJw0Glv8eUbTXqxBRuHev7D1l5MN8fNVA+IocKbyhhcuQIDAQAB';

/** Extension id derived from EXTENSION_PUBLIC_KEY. */
export const EXTENSION_ID = 'ddkfbdheopficbcmkicindphjpglodnh';

/** Default loopback port of the MCP HTTP endpoint. */
export const DEFAULT_PORT = 12307;
