# Third-party notices

`@uniqbit/mate-mcp` is MIT licensed, like the rest of Mate. This file lists the third-party
software it depends on, with the notices their licenses require.

The package uses the Model Context Protocol TypeScript SDK. npm installs the SDK and the packages
it pulls in rather than bundling them, so each one ships with its own license file in
`node_modules`. None of them ships a `NOTICE` file. All are permissive.

## `@modelcontextprotocol/sdk` (MIT)

- Source: https://github.com/modelcontextprotocol/typescript-sdk

```
MIT License

Copyright (c) 2024 Anthropic, PBC

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Packages the SDK pulls in

- MIT: `@hono/node-server`, `accepts`, `ajv`, `ajv-formats`, `body-parser`, `bytes`,
  `content-disposition`, `content-type`, `cookie`, `cookie-signature`, `cors`, `cross-spawn`,
  `depd`, `ee-first`, `encodeurl`, `escape-html`, `etag`, `eventsource`, `eventsource-parser`,
  `express`, `express-rate-limit`, `finalhandler`, `forwarded`, `fresh`, `hono`, `http-errors`,
  `ipaddr.js`, `is-promise`, `jose`, `media-typer`, `merge-descriptors`, `object-assign`,
  `on-finished`, `parseurl`, `path-to-regexp`, `pkce-challenge`, `proxy-addr`, `range-parser`,
  `raw-body`, `router`, `send`, `serve-static`, `statuses`, `toidentifier`, `type-is`,
  `unpipe`, `vary`
- ISC: `once`, `setprototypeof`, `wrappy`, `zod-to-json-schema`
- BSD-2-Clause: `json-schema-typed`
