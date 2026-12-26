# Changelog

## [0.28.0](https://github.com/sapieonic/magick-agency/compare/observability-v0.27.1...observability-v0.28.0) (2026-12-26)


### Features

* **server,console,domain,db,contracts:** run a MagickVoice automation after each campaign call ([#200](https://github.com/sapieonic/magick-agency/issues/200)) ([f3c941f](https://github.com/sapieonic/magick-agency/commit/f3c941fc0a47b7a5b7dd061bdb7aa4f87df164a3))

## [0.27.1](https://github.com/sapieonic/magick-agency/compare/observability-v0.27.0...observability-v0.27.1) (2026-12-20)


### Dependencies

* **server,docker,ci:** Node 24 LTS and Redis 8 for the images, CI and dev stack ([#188](https://github.com/sapieonic/magick-agency/issues/188)) ([0e801c6](https://github.com/sapieonic/magick-agency/commit/0e801c685be0d43f182de26de678637463f319f7))

## [0.27.0](https://github.com/sapieonic/magick-agency/compare/observability-v0.26.0...observability-v0.27.0) (2026-12-20)


### ⚠ BREAKING CHANGES

* **server,console,super-admin,mobile,db,contracts,aws,docker:** a deployment that never set AGENCY_RETENTION_DAYS now deletes customer data older than 180 days on its first purge.

### Bug Fixes

* **server,console,super-admin,mobile,db,contracts,aws,docker:** close the 35 findings of the 2026-12-19 security audit ([#185](https://github.com/sapieonic/magick-agency/issues/185)) ([56bc8c3](https://github.com/sapieonic/magick-agency/commit/56bc8c3f3725701822932ff0bbdd92b4ab41171b))

## [0.26.0](https://github.com/sapieonic/magick-agency/compare/observability-v0.25.0...observability-v0.26.0) (2026-12-13)


### Features

* **server,console,super-admin,mobile,contracts,db:** put an organisation's account on hold (tenant access phase 1) ([#162](https://github.com/sapieonic/magick-agency/issues/162)) ([bb20290](https://github.com/sapieonic/magick-agency/commit/bb202903043cf1a7d704a9c033a9caacb1a0a1e1))

## [0.25.0](https://github.com/sapieonic/magick-agency/compare/observability-v0.24.0...observability-v0.25.0) (2026-12-07)


### Features

* **server,console,contracts,domain,db,observability:** predictive dialling phase 2: ring first, pick the agent at the answer, the brake live, behind agency_predictive_enabled ([#152](https://github.com/sapieonic/magick-agency/issues/152)) ([8838158](https://github.com/sapieonic/magick-agency/commit/8838158628646f3b242fe204591fb1f480f92706))


### Bug Fixes

* unstick wrap-ups, keep hidden consoles connected, judge recordings by file length ([#153](https://github.com/sapieonic/magick-agency/issues/153)) ([a37547a](https://github.com/sapieonic/magick-agency/commit/a37547a2273d33ca2b9020024d74187b0289f1b3))

## [0.24.0](https://github.com/sapieonic/magick-agency/compare/observability-v0.23.0...observability-v0.24.0) (2026-12-06)


### Features

* **domain,server,contracts,observability,super-admin:** predictive dialling phase 1: extension points, live estimates, brake, simulator and the go/no-go (PR1–PR14) ([#148](https://github.com/sapieonic/magick-agency/issues/148)) ([055c692](https://github.com/sapieonic/magick-agency/commit/055c6927648e02673ccd73977c1e90bed1860cbd))

## [0.23.0](https://github.com/sapieonic/magick-agency/compare/observability-v0.22.0...observability-v0.23.0) (2026-12-05)


### Features

* **server,super-admin,console,contracts,db,observability:** Twilio as a third carrier, on the service's account and tenants' own, outbound and inbound (TW1–TW33) ([#144](https://github.com/sapieonic/magick-agency/issues/144)) ([9796cab](https://github.com/sapieonic/magick-agency/commit/9796cab33ab821f54b4d5337060cd5b8562daea1))

## [0.22.0](https://github.com/sapieonic/magick-agency/compare/observability-v0.21.0...observability-v0.22.0) (2026-12-01)


### Features

* **server,console,contracts,db,e2e:** MagickVoice phase 3: automations live, signed events, events sweep ([#142](https://github.com/sapieonic/magick-agency/issues/142)) ([bcf4ffb](https://github.com/sapieonic/magick-agency/commit/bcf4ffbf4e00b8ebd785af8193f0df3be05bf1ac))
* **server,console,contracts,db:** link an account to MagickVoice, with the automation rules, run log and worker ([#139](https://github.com/sapieonic/magick-agency/issues/139)) ([29fb3b2](https://github.com/sapieonic/magick-agency/commit/29fb3b2807efe560b1b967f7936b0cd7e00917aa))
* **server:** WhatsApp after an outcome, through MagickVoice ([#141](https://github.com/sapieonic/magick-agency/issues/141)) ([295e18d](https://github.com/sapieonic/magick-agency/commit/295e18d6fbcd3215bb9bbbe1276c44a4ab12968d))

## [0.21.0](https://github.com/sapieonic/magick-agency/compare/observability-v0.20.0...observability-v0.21.0) (2026-11-28)


### Features

* **server,console,contracts,domain,observability:** Team performance on Reports, how the whole team did on one campaign or all (TP1–TP20) ([#138](https://github.com/sapieonic/magick-agency/issues/138)) ([0f40623](https://github.com/sapieonic/magick-agency/commit/0f40623bbe22c148633410f57c00e006ccfb5a48))

## [0.20.0](https://github.com/sapieonic/magick-agency/compare/observability-v0.19.0...observability-v0.20.0) (2026-11-26)


### Features

* **server,console,super-admin,contracts,db,observability,web-ui:** VoiceLink on tenants' own carrier accounts, with carrier account modes (CR1–CR15) ([#130](https://github.com/sapieonic/magick-agency/issues/130)) ([eebb67a](https://github.com/sapieonic/magick-agency/commit/eebb67ac8af7cb1418239fafce9cc3c73e248d9e))

## [0.19.0](https://github.com/sapieonic/magick-agency/compare/observability-v0.18.0...observability-v0.19.0) (2026-11-24)


### Features

* **domain,server,db,console,contracts,observability:** abandonment grace per campaign (default 3 s), a Resume warning and answer-to-audio on the dashboard ([#124](https://github.com/sapieonic/magick-agency/issues/124)) ([9cf0280](https://github.com/sapieonic/magick-agency/commit/9cf02808fb1101b968791a2bb4129430be91a015))

## [0.18.0](https://github.com/sapieonic/magick-agency/compare/observability-v0.17.0...observability-v0.18.0) (2026-11-21)


### Features

* **server,console,contracts,domain,db,observability:** Compare agents, a metric-driven comparison of agents on Reports ([#113](https://github.com/sapieonic/magick-agency/issues/113)) ([f044649](https://github.com/sapieonic/magick-agency/commit/f044649d88410421bf526e855fd6943394137b76))

## [0.17.0](https://github.com/sapieonic/magick-agency/compare/observability-v0.16.0...observability-v0.17.0) (2026-11-20)


### Features

* carry every package's version in logs, traces and metrics ([#108](https://github.com/sapieonic/magick-agency/issues/108)) ([5fd83eb](https://github.com/sapieonic/magick-agency/commit/5fd83eb938d40daa92fb1bfaa43bc9cc043c6b93))
* **server,console,mobile,contracts,db:** the agent station redesign, phases 0 to 2 ([#110](https://github.com/sapieonic/magick-agency/issues/110)) ([d3d50e2](https://github.com/sapieonic/magick-agency/commit/d3d50e295e377d42c4bb583dbce05e46dff89c92))

## [0.16.0](https://github.com/sapieonic/magick-agency/compare/observability-v0.15.0...observability-v0.16.0) (2026-11-19)


### Features

* **console,server,mobile:** the Live floor's Phase 3 ([#102](https://github.com/sapieonic/magick-agency/issues/102)) ([8ef92ac](https://github.com/sapieonic/magick-agency/commit/8ef92acfc0262adaa4a6c2af0771ef327eea824c))

## [0.15.0](https://github.com/sapieonic/magick-agency/compare/observability-v0.14.0...observability-v0.15.0) (2026-11-18)


### Features

* **server,db,observability:** say why the AI vendor refuses call analysis, and alert when it does not stop ([#96](https://github.com/sapieonic/magick-agency/issues/96)) ([915c51e](https://github.com/sapieonic/magick-agency/commit/915c51e2ebc46f9c0e988d3b06977d6d015a3d13))

## [0.14.0](https://github.com/sapieonic/magick-agency/compare/observability-v0.13.0...observability-v0.14.0) (2026-11-17)


### Features

* **server,console,mobile:** live call listening for supervisors ([#94](https://github.com/sapieonic/magick-agency/issues/94)) ([53dbadc](https://github.com/sapieonic/magick-agency/commit/53dbadcc931827421960f5dda7ae0968d747746c))

## [0.13.0](https://github.com/sapieonic/magick-agency/compare/observability-v0.12.1...observability-v0.13.0) (2026-11-16)


### Features

* **server,console,mobile,contracts,db,report-renderer:** honour recording off, promise to pay, Do Not Call scope, soft-phone results and a checked import ([#90](https://github.com/sapieonic/magick-agency/issues/90)) ([69c4ffc](https://github.com/sapieonic/magick-agency/commit/69c4ffc0816044abad051eba6f44199c2965a325))

## [0.12.1](https://github.com/sapieonic/magick-agency/compare/observability-v0.12.0...observability-v0.12.1) (2026-11-14)


### Performance Improvements

* **server,db,observability:** database hygiene phase 1 ([#85](https://github.com/sapieonic/magick-agency/issues/85)) ([6da4476](https://github.com/sapieonic/magick-agency/commit/6da4476e1721b7069ace972fe6f0d04c55fe314d))

## [0.12.0](https://github.com/sapieonic/magick-agency/compare/observability-v0.11.0...observability-v0.12.0) (2026-11-13)


### Features

* **server,mobile:** ring an away agent's phone for inbound calls (Mode B) ([#80](https://github.com/sapieonic/magick-agency/issues/80)) ([f3e2e53](https://github.com/sapieonic/magick-agency/commit/f3e2e53fd7ccbfb31c15de120f84fe01a4d06fdc))

## [0.11.0](https://github.com/sapieonic/magick-agency/compare/observability-v0.10.0...observability-v0.11.0) (2026-11-11)


### Features

* **server,mobile,contracts,console:** take inbound calls on the agent app's station ([#71](https://github.com/sapieonic/magick-agency/issues/71)) ([bff4694](https://github.com/sapieonic/magick-agency/commit/bff4694127b18ad53d41c873f3081c175196bf52))

## [0.10.0](https://github.com/sapieonic/magick-agency/compare/observability-v0.9.0...observability-v0.10.0) (2026-11-10)


### Features

* **server,console,super-admin,contracts,db,domain,observability,mobile:** inbound calls on Plivo numbers, with sticky agents, a team queue and Missed calls ([#66](https://github.com/sapieonic/magick-agency/issues/66)) ([851a9a8](https://github.com/sapieonic/magick-agency/commit/851a9a88dade52ce09cc020ff0f048dd1ac1ab4c))

## [0.9.0](https://github.com/sapieonic/magick-agency/compare/observability-v0.8.0...observability-v0.9.0) (2026-11-09)


### Features

* **server,console,report-renderer,contracts,db,web-ui,observability:** agent, campaign and account reports as PDF and Excel ([#60](https://github.com/sapieonic/magick-agency/issues/60)) ([9506c81](https://github.com/sapieonic/magick-agency/commit/9506c81f33fae5a8d0ce56fb885b63857fa462c3))

## [0.8.0](https://github.com/sapieonic/magick-agency/compare/observability-v0.7.0...observability-v0.8.0) (2026-11-07)


### Features

* **server,console,super-admin,contracts,db,mobile:** Plivo on tenants' own carrier accounts ([#56](https://github.com/sapieonic/magick-agency/issues/56)) ([1b3384a](https://github.com/sapieonic/magick-agency/commit/1b3384a05e9906efec2e9be5631f192115d4cd4e))

## [0.7.0](https://github.com/sapieonic/magick-agency/compare/observability-v0.6.0...observability-v0.7.0) (2026-11-07)


### Features

* **server,console,contracts,db:** dedicated caller ID per agent on a campaign ([#51](https://github.com/sapieonic/magick-agency/issues/51)) ([0d89c15](https://github.com/sapieonic/magick-agency/commit/0d89c15844269ce446cc77075c3423f0cf604c5c))

## [0.6.0](https://github.com/sapieonic/magick-agency/compare/observability-v0.5.0...observability-v0.6.0) (2026-11-05)


### ⚠ BREAKING CHANGES

* **server,console,db,contracts:** several running campaigns per account ([#44](https://github.com/sapieonic/magick-agency/issues/44))

### Features

* **server,console,db,contracts:** several running campaigns per account ([#44](https://github.com/sapieonic/magick-agency/issues/44)) ([da33207](https://github.com/sapieonic/magick-agency/commit/da33207080d817c58eb63d7cdf7c4d8a310ac7f9))

## [0.5.0](https://github.com/sapieonic/magick-agency/compare/observability-v0.4.0...observability-v0.5.0) (2026-11-05)


### Features

* **server,console,mobile,db,contracts:** campaign insights page ([#39](https://github.com/sapieonic/magick-agency/issues/39)) ([2183301](https://github.com/sapieonic/magick-agency/commit/2183301fdb6d384839a3af359de0740bfcd742de))

## [0.4.0](https://github.com/sapieonic/magick-agency/compare/observability-v0.3.0...observability-v0.4.0) (2026-11-04)


### Features

* **server,console,mobile,contracts,db,domain:** contact assignment, My contacts and agent retry ([#33](https://github.com/sapieonic/magick-agency/issues/33)) ([38aea1b](https://github.com/sapieonic/magick-agency/commit/38aea1b1d660a56c2f9d25885511f391dbd4905c))

## [0.3.0](https://github.com/sapieonic/magick-agency/compare/observability-v0.2.0...observability-v0.3.0) (2026-11-03)


### Features

* **server,console:** carry 400–500 simultaneous calls on one host ([#29](https://github.com/sapieonic/magick-agency/issues/29)) ([16ebb23](https://github.com/sapieonic/magick-agency/commit/16ebb233721a8bd6aedb05f795005fdb95fd845c))

## [0.2.0](https://github.com/sapieonic/magick-agency/compare/observability-v0.1.0...observability-v0.2.0) (2026-11-01)


### ⚠ BREAKING CHANGES

* **server,console,super-admin:** an account_admin, tenant_admin or tenant_owner invitation can no longer be accepted from a sign-in on a different email address.

### Features

* **server,console:** soft phone: ad hoc dialing, campaign-tagged outcomes and call fields, switch from a running campaign ([#21](https://github.com/sapieonic/magick-agency/issues/21)) ([335ffce](https://github.com/sapieonic/magick-agency/commit/335ffce169082af4cddebf7640d70c371262cd29))


### Bug Fixes

* **server,console,super-admin:** send invite emails to every invited role ([#20](https://github.com/sapieonic/magick-agency/issues/20)) ([c9fd548](https://github.com/sapieonic/magick-agency/commit/c9fd5481ab6eb09509dea2905953efd7409a5005))
