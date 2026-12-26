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

## Other direct dependencies

- ISC: `yaml`
- MIT: `zod`

## Packages the SDK pulls in

Its whole dependency tree, as installed with SDK 1.32.2:

- MIT: `@hono/node-server`, `accepts`, `ajv`, `ajv-formats`, `body-parser`, `bytes`,
  `call-bind-apply-helpers`, `call-bound`, `content-disposition`, `content-type`, `cookie`,
  `cookie-signature`, `cors`, `cross-spawn`, `debug`, `depd`, `dunder-proto`, `ee-first`,
  `encodeurl`, `es-define-property`, `es-errors`, `es-object-atoms`, `escape-html`, `etag`,
  `eventsource`, `eventsource-parser`, `express`, `express-rate-limit`, `fast-deep-equal`,
  `finalhandler`, `forwarded`, `fresh`, `function-bind`, `get-intrinsic`, `get-proto`, `gopd`,
  `has-symbols`, `hasown`, `hono`, `http-errors`, `iconv-lite`, `ip-address`, `ipaddr.js`,
  `is-promise`, `jose`, `json-schema-traverse`, `math-intrinsics`, `media-typer`,
  `merge-descriptors`, `mime-db`, `mime-types`, `ms`, `negotiator`, `object-assign`,
  `object-inspect`, `on-finished`, `parseurl`, `path-key`, `path-to-regexp`, `pkce-challenge`,
  `proxy-addr`, `range-parser`, `raw-body`, `require-from-string`, `router`, `safer-buffer`, `send`,
  `serve-static`, `shebang-command`, `shebang-regex`, `side-channel`, `side-channel-list`,
  `side-channel-map`, `side-channel-weakmap`, `statuses`, `toidentifier`, `type-is`, `unpipe`,
  `vary`, `zod`
- ISC: `inherits`, `isexe`, `once`, `setprototypeof`, `which`, `wrappy`, `zod-to-json-schema`
- BSD-3-Clause: `fast-uri`, `qs`
- BSD-2-Clause: `json-schema-typed`
