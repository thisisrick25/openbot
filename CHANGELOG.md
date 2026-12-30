# Changelog

## [0.3.0](https://github.com/thisisrick25/openbot/compare/v0.2.0...v0.3.0) (2026-12-30)


### Features

* **action:** reply to the command comment and ignore bot comments ([6e43c33](https://github.com/thisisrick25/openbot/commit/6e43c33854d38b09a82864a79e92b77977ae5cad))
* **app:** pass the command comment to the job and quote it in replies ([e132722](https://github.com/thisisrick25/openbot/commit/e132722d1d3dd1db979d5b2306ee87477b3af6c5))
* **core:** react to the command comment and reply to it ([76985e3](https://github.com/thisisrick25/openbot/commit/76985e3341cc20d6dfe5850625894c943f4a712a))
* **core:** vary the placeholder phrase between runs ([1902e98](https://github.com/thisisrick25/openbot/commit/1902e98198e6ba0e51330ca833f9404ca19c4a05))
* react to the command comment and reply to it ([9a9bf42](https://github.com/thisisrick25/openbot/commit/9a9bf4222048d49a4b7bab9f33e53b6410b3ca54))

## 0.2.0 (2026-12-29)


### Features

* **action:** add composite GitHub Action shell wrapping the core engine ([49472ad](https://github.com/thisisrick25/openbot/commit/49472ad02a0cbe54635d27ffde6329eaffd17955))
* **core:** add agent runner with env allowlist, inline config denial, timeout ([2c1db80](https://github.com/thisisrick25/openbot/commit/2c1db8099da41f0530ec7acf6f52036b5180b833))
* **core:** add fake opencode test double ([b427664](https://github.com/thisisrick25/openbot/commit/b427664cf6360f77f2dc8faecad970e021ab9d69))
* **core:** add PR review poster (COMMENT-only) with footer ([1eb5bfc](https://github.com/thisisrick25/openbot/commit/1eb5bfc8a83e788721cd7c945d42d7d150ecf1c1))
* **core:** add PR/issue context fetch with diff truncation ([73622c3](https://github.com/thisisrick25/openbot/commit/73622c37e5b6c0aceeeef326c7197c3dba94f68d))
* **core:** add public barrel exports ([7198718](https://github.com/thisisrick25/openbot/commit/719871823fa8bba585530cbba7695d642d2058ad))
* **core:** add read-only engine orchestration (gate→context→clone→run→sanitize→post) ([e3821ae](https://github.com/thisisrick25/openbot/commit/e3821aeb8773d94a6c86591f0ce32ad41e266d10))
* **core:** add repo config schema and loader ([44736fd](https://github.com/thisisrick25/openbot/commit/44736fde8dcf22fe410043c9a3a7b15ff5842bdd))
* **core:** add review and oc prompt builders with verdict contract ([a0157bf](https://github.com/thisisrick25/openbot/commit/a0157bfcd91cc2e9e5841ddb4fda83f31fd5af71))
* **core:** add secret sanitizer with assertNoConfiguredSecrets hard gate ([8d4b6d2](https://github.com/thisisrick25/openbot/commit/8d4b6d24635a94d0ce5df3d5c3cd1a51e2b08e5b))
* **core:** add slash command parser (/review, /oc) ([2b983f7](https://github.com/thisisrick25/openbot/commit/2b983f7952b9abd5d6c265e76abb274414841cb7))
* **core:** add tolerant JSONL event stream parser ([59ee3ce](https://github.com/thisisrick25/openbot/commit/59ee3ce46658cd2d41e5f63d602881cfeaa9240a))
* **core:** add workspace clone with pinned SHA verify and symlink strip ([ab88de3](https://github.com/thisisrick25/openbot/commit/ab88de384d2129abc3f882edc02d283cacd71af3))
* **core:** add write-access gate (fail-closed) ([d2668ad](https://github.com/thisisrick25/openbot/commit/d2668adeb6f182a7c3f3d85bc4b00d0ad05cf208))
* post as the openbot GitHub App via OIDC token exchange ([a064a4d](https://github.com/thisisrick25/openbot/commit/a064a4dcfbe3462437a0cc19f5e70362ae3d28b8))
* post as the openbot GitHub App via OIDC token exchange ([ca9f069](https://github.com/thisisrick25/openbot/commit/ca9f06964f53c4f02c1d206dab35bd08397658d7))
* support any OpenCode provider + structured reviews with inline comments ([5db57bb](https://github.com/thisisrick25/openbot/commit/5db57bb25a5e1a5e5477350625371b1f43d748f1))
* support any OpenCode provider, structured reviews with inline comments ([2a950f1](https://github.com/thisisrick25/openbot/commit/2a950f1a9030b2931cf1afa2e36de7baac19c81a))
* support NVIDIA NIM provider and wire repo-config model to the CLI ([84a11a6](https://github.com/thisisrick25/openbot/commit/84a11a6bc073210eecdddcf29ef50b33270c1248))


### Bug Fixes

* **action:** add pino as direct dep for ESM resolution ([1266b37](https://github.com/thisisrick25/openbot/commit/1266b373d52b535c7a05f38ed88e25b5545182ae))
* **action:** add pnpm install step + keep pino bundled (ESM externalization removed) ([9eecbef](https://github.com/thisisrick25/openbot/commit/9eecbef4039838b6ee9ed45d315214559df1c7b0))
* **action:** bundle pino (deps installed at runtime) ([81b6391](https://github.com/thisisrick25/openbot/commit/81b63915651e38f4aea7e1209d3ffc38657d2604))
* **action:** combine GITHUB_EVENT_NAME + payload.action for event routing ([8408f61](https://github.com/thisisrick25/openbot/commit/8408f6116277845d625d20e2e46132b8a96844f2))
* **action:** configure NVIDIA NIM and fail closed on agent errors ([b1e843d](https://github.com/thisisrick25/openbot/commit/b1e843d5eebf40a842549934254339e67888b742))
* **action:** correct pinned CLI checksum lookup ([efb8a8a](https://github.com/thisisrick25/openbot/commit/efb8a8a79f72ca095a18a983ac80a68b28e2f9c2))
* **action:** enable corepack before setup-node for pnpm cache ([693eeeb](https://github.com/thisisrick25/openbot/commit/693eeeb8616a6c16e846baa86af8a78bdf070ff7))
* **action:** enable corepack for pnpm install ([3d3d130](https://github.com/thisisrick25/openbot/commit/3d3d130ab3875b2ff6cf3b8d40b6f5d7cd9ddd66))
* **action:** externalize node builtins for ESM bundling (fixes pino require) ([d5bce23](https://github.com/thisisrick25/openbot/commit/d5bce23198e1c21c9732b80bd194801183508c26))
* **action:** externalize pino (loads from node_modules at runtime) ([19282e9](https://github.com/thisisrick25/openbot/commit/19282e9ff9e866a574c60e64e2dc1a89ed5a7a37))
* **action:** externalize pino to fix ESM bundling ([e433ed8](https://github.com/thisisrick25/openbot/commit/e433ed8a53db6338bbb3c7c505412d22a185034c))
* **action:** externalize yaml too (require('process') in ESM) ([7166351](https://github.com/thisisrick25/openbot/commit/7166351acfb9c89dcc2afc9a3ad415afa4a34031))
* **action:** install pinned OpenCode CLI on runner ([f4b1912](https://github.com/thisisrick25/openbot/commit/f4b19126c2739b464bf0e1eb92bac4bae4e2b60c))
* **action:** pass GITHUB_TOKEN and GITHUB_EVENT_PATH to composite action ([b43651d](https://github.com/thisisrick25/openbot/commit/b43651d22465d849675267811caddd8f36628aa3))
* **action:** read event name from GITHUB_EVENT_NAME env, not payload ([e50337e](https://github.com/thisisrick25/openbot/commit/e50337ed5eaefa4678a52c1b1f7d0887e359b1cc))
* **action:** run dist from action path so node_modules resolve ([56a896e](https://github.com/thisisrick25/openbot/commit/56a896ee9d4054ab39e52b4d9c157ed8a3ec752c))
* **action:** update model to nemotron-3.5-lightning-30b-a3b and enhance failure handling ([a821e03](https://github.com/thisisrick25/openbot/commit/a821e03fc5001b4fbdca0feb1f0b5b1a1c5eceb8))
* **core:** classify agent failures without exposing output ([ec3c5eb](https://github.com/thisisrick25/openbot/commit/ec3c5eb1042d3dca7afdf2a628296aec967430af))
* **core:** escape NULs in agent prompts ([ad288ca](https://github.com/thisisrick25/openbot/commit/ad288ca9e1c7242ed6b534904fa5c900b6b05b11))
* **core:** only post suggestion blocks that can replace the line ([ae16a84](https://github.com/thisisrick25/openbot/commit/ae16a842373620610a280761ef9b1e982545de08))
* **core:** only post suggestion blocks that can replace the line ([09cf919](https://github.com/thisisrick25/openbot/commit/09cf919ace989d212ffc918f58630ac1a586c6a8))
* **nim:** align provider id with model signature ([2a77e63](https://github.com/thisisrick25/openbot/commit/2a77e63ffb4171706d6285aff5898ff59255ef6e))
* restore core scaffold files lost in history rewrite and repair type seams ([e11d21f](https://github.com/thisisrick25/openbot/commit/e11d21fc228169c8ddd0a9ae8666a320b9239874))
