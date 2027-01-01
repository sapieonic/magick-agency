# Changelog

## [0.52.0](https://github.com/sapieonic/magick-agency/compare/server-v0.51.1...server-v0.52.0) (2027-01-01)


### Features

* **server,console,db,contracts:** refuse a campaign name already used in the account ([#209](https://github.com/sapieonic/magick-agency/issues/209)) ([bab9371](https://github.com/sapieonic/magick-agency/commit/bab937126c09dc18b0a60399e708eeeea28d9bed))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.47.0
    * @magick-agency/db bumped to 0.42.0
    * @magick-agency/domain bumped to 0.26.1
  * devDependencies
    * @magick-agency/report-renderer bumped to 0.9.5

## [0.51.1](https://github.com/sapieonic/magick-agency/compare/server-v0.51.0...server-v0.51.1) (2026-12-26)


### Bug Fixes

* **server:** call MagickVoice at https://appi.magickvoice.com by default ([#203](https://github.com/sapieonic/magick-agency/issues/203)) ([7729e49](https://github.com/sapieonic/magick-agency/commit/7729e494a4017ee79759bf9def514564c80d34e6))

## [0.51.0](https://github.com/sapieonic/magick-agency/compare/server-v0.50.0...server-v0.51.0) (2026-12-26)


### Features

* **server,console,domain,db,contracts:** run a MagickVoice automation after each campaign call ([#200](https://github.com/sapieonic/magick-agency/issues/200)) ([f3c941f](https://github.com/sapieonic/magick-agency/commit/f3c941fc0a47b7a5b7dd061bdb7aa4f87df164a3))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.46.0
    * @magick-agency/db bumped to 0.41.0
    * @magick-agency/domain bumped to 0.26.0
    * @magick-agency/observability bumped to 0.28.0
  * devDependencies
    * @magick-agency/report-renderer bumped to 0.9.4

## [0.50.0](https://github.com/sapieonic/magick-agency/compare/server-v0.49.0...server-v0.50.0) (2026-12-24)


### Features

* **console,super-admin,web-ui,server,db:** fix the erase timeout, show or hide passwords, light or dark on the agent's menu, and clearer call history ([#198](https://github.com/sapieonic/magick-agency/issues/198)) ([103a7c8](https://github.com/sapieonic/magick-agency/commit/103a7c8e63c1fa251a4cecabe1c785ba5701addb))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/db bumped to 0.40.0

## [0.49.0](https://github.com/sapieonic/magick-agency/compare/server-v0.48.2...server-v0.49.0) (2026-12-22)


### Features

* **server,console,super-admin,contracts:** choose at erase time whether to block the number ([#195](https://github.com/sapieonic/magick-agency/issues/195)) ([a169af6](https://github.com/sapieonic/magick-agency/commit/a169af65abc9bb16ecee8ba422a39982d50cd2ed))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.45.0
    * @magick-agency/db bumped to 0.39.3
    * @magick-agency/domain bumped to 0.25.3
  * devDependencies
    * @magick-agency/report-renderer bumped to 0.9.3

## [0.48.2](https://github.com/sapieonic/magick-agency/compare/server-v0.48.1...server-v0.48.2) (2026-12-21)


### Dependencies

* **docker,ci,report-renderer:** Postgres 19 for the dev stack, CI and e2e ([#191](https://github.com/sapieonic/magick-agency/issues/191)) ([b25cacb](https://github.com/sapieonic/magick-agency/commit/b25cacba3d9478e4e6dab659a2b0566cd1c503f8))
* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.44.0
    * @magick-agency/db bumped to 0.39.2
    * @magick-agency/domain bumped to 0.25.2
  * devDependencies
    * @magick-agency/report-renderer bumped to 0.9.2

## [0.48.1](https://github.com/sapieonic/magick-agency/compare/server-v0.48.0...server-v0.48.1) (2026-12-20)


### Dependencies

* **server,docker,ci:** Node 24 LTS and Redis 8 for the images, CI and dev stack ([#188](https://github.com/sapieonic/magick-agency/issues/188)) ([0e801c6](https://github.com/sapieonic/magick-agency/commit/0e801c685be0d43f182de26de678637463f319f7))
* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/db bumped to 0.39.1
    * @magick-agency/domain bumped to 0.25.1
    * @magick-agency/observability bumped to 0.27.1
  * devDependencies
    * @magick-agency/report-renderer bumped to 0.9.1

## [0.48.0](https://github.com/sapieonic/magick-agency/compare/server-v0.47.0...server-v0.48.0) (2026-12-20)


### ⚠ BREAKING CHANGES

* **server,console,super-admin,mobile,db,contracts,aws,docker:** a deployment that never set AGENCY_RETENTION_DAYS now deletes customer data older than 180 days on its first purge.

### Features

* **server,console,contracts:** My calls for agents: outcome filter, Play and a customer's calls (CL61–CL65) ([#184](https://github.com/sapieonic/magick-agency/issues/184)) ([bfbe604](https://github.com/sapieonic/magick-agency/commit/bfbe60402befee3ea7e257465fcd2f3088741952))
* **web-ui,console,super-admin,mobile,server:** Newsprint palettes, generated app colours and Call coming on Live floor (B29, LF42) ([#181](https://github.com/sapieonic/magick-agency/issues/181)) ([b921c15](https://github.com/sapieonic/magick-agency/commit/b921c159c8001c3bc85c8f91fbcbc2eb8acf49f0))


### Bug Fixes

* **server,console,super-admin,mobile,db,contracts,aws,docker:** close the 35 findings of the 2026-12-19 security audit ([#185](https://github.com/sapieonic/magick-agency/issues/185)) ([56bc8c3](https://github.com/sapieonic/magick-agency/commit/56bc8c3f3725701822932ff0bbdd92b4ab41171b))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.43.0
    * @magick-agency/db bumped to 0.39.0
    * @magick-agency/domain bumped to 0.25.0
    * @magick-agency/observability bumped to 0.27.0
  * devDependencies
    * @magick-agency/report-renderer bumped to 0.9.0

## [0.47.0](https://github.com/sapieonic/magick-agency/compare/server-v0.46.0...server-v0.47.0) (2026-12-18)


### Features

* **console,server:** choose per campaign what agents can see ([#176](https://github.com/sapieonic/magick-agency/issues/176)) ([c1e6e0b](https://github.com/sapieonic/magick-agency/commit/c1e6e0ba569c7dc5672ef21572c262e0e03a28b2))
* **console,server:** choose which accounts use each phone number ([#175](https://github.com/sapieonic/magick-agency/issues/175)) ([0b1f71e](https://github.com/sapieonic/magick-agency/commit/0b1f71ec726c2c20295a390ce4004dfa34d7c54e))
* **console,server:** rename accounts and choose which accounts each member opens ([#174](https://github.com/sapieonic/magick-agency/issues/174)) ([d188b52](https://github.com/sapieonic/magick-agency/commit/d188b523699be9aa1580ebecc18b14de0a1159ba))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.42.0
    * @magick-agency/db bumped to 0.38.0
    * @magick-agency/domain bumped to 0.24.0
  * devDependencies
    * @magick-agency/report-renderer bumped to 0.8.1

## [0.46.0](https://github.com/sapieonic/magick-agency/compare/server-v0.45.1...server-v0.46.0) (2026-12-17)


### ⚠ BREAKING CHANGES

* **server,contracts,db:** agency_calls.status, the attempt outcome, the release reason and the manual call's outcome and end reason have a new value, `unreachable`. A client that switches on them must handle it (the console and the mobile app here do).

### Features

* **console,mobile,server:** a call-coming tone, and a campaign setting to turn call tones off ([#173](https://github.com/sapieonic/magick-agency/issues/173)) ([513a3a3](https://github.com/sapieonic/magick-agency/commit/513a3a3db39a1e4984d87a336930dd639842b7c6))
* **server,contracts,db:** a switched-off phone gets its own outcome, and every call keeps the carrier's cause ([#171](https://github.com/sapieonic/magick-agency/issues/171)) ([6219d70](https://github.com/sapieonic/magick-agency/commit/6219d704ca4751c75c7e1e3e624217a7adf8e711))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.41.0
    * @magick-agency/db bumped to 0.37.0
    * @magick-agency/domain bumped to 0.23.0
  * devDependencies
    * @magick-agency/report-renderer bumped to 0.8.0

## [0.45.1](https://github.com/sapieonic/magick-agency/compare/server-v0.45.0...server-v0.45.1) (2026-12-14)


### Bug Fixes

* **server,console,contracts:** hide the AI vendor and model on call summaries ([#168](https://github.com/sapieonic/magick-agency/issues/168)) ([d14e2a7](https://github.com/sapieonic/magick-agency/commit/d14e2a73aa8829091cc86232299c8ccb888501a3))
* **server,console:** let unassign return exhausted contacts to the pool ([#166](https://github.com/sapieonic/magick-agency/issues/166)) ([eb45934](https://github.com/sapieonic/magick-agency/commit/eb45934631b27a08885a84fd15bf24426c3699bf))
* **server:** transcribe a call's whole recording, not only its first talk-time seconds ([#167](https://github.com/sapieonic/magick-agency/issues/167)) ([6c39bee](https://github.com/sapieonic/magick-agency/commit/6c39bee5e3d6edd96b43ed6020015e102c30b622))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.40.1
    * @magick-agency/db bumped to 0.36.1
    * @magick-agency/domain bumped to 0.22.2
  * devDependencies
    * @magick-agency/report-renderer bumped to 0.7.2

## [0.45.0](https://github.com/sapieonic/magick-agency/compare/server-v0.44.0...server-v0.45.0) (2026-12-13)


### Features

* **server,console,contracts,db:** retry a call's failed summary, one call or a list's, for supervisors ([#161](https://github.com/sapieonic/magick-agency/issues/161)) ([4e83eaa](https://github.com/sapieonic/magick-agency/commit/4e83eaa7c9876794099e95b0ee74c63e8cd88758))
* **server,console,super-admin,mobile,contracts,db:** put an organisation's account on hold (tenant access phase 1) ([#162](https://github.com/sapieonic/magick-agency/issues/162)) ([bb20290](https://github.com/sapieonic/magick-agency/commit/bb202903043cf1a7d704a9c033a9caacb1a0a1e1))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.40.0
    * @magick-agency/db bumped to 0.36.0
    * @magick-agency/domain bumped to 0.22.1
    * @magick-agency/observability bumped to 0.26.0
  * devDependencies
    * @magick-agency/report-renderer bumped to 0.7.1

## [0.44.0](https://github.com/sapieonic/magick-agency/compare/server-v0.43.0...server-v0.44.0) (2026-12-12)


### Features

* **server,console,contracts,mobile,db,e2e:** predictive dialling phase 3: choose the mode in the console, monitor it, the station and app, answering-machine detection ([#156](https://github.com/sapieonic/magick-agency/issues/156)) ([9269107](https://github.com/sapieonic/magick-agency/commit/9269107b1cf1151582420cdfb460752edbb4a7d2))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.39.0
    * @magick-agency/db bumped to 0.35.0
    * @magick-agency/domain bumped to 0.22.0
  * devDependencies
    * @magick-agency/report-renderer bumped to 0.7.0

## [0.43.0](https://github.com/sapieonic/magick-agency/compare/server-v0.42.0...server-v0.43.0) (2026-12-07)


### Features

* **server,console,contracts,domain,db,observability:** predictive dialling phase 2: ring first, pick the agent at the answer, the brake live, behind agency_predictive_enabled ([#152](https://github.com/sapieonic/magick-agency/issues/152)) ([8838158](https://github.com/sapieonic/magick-agency/commit/8838158628646f3b242fe204591fb1f480f92706))
* **server:** default Gemini transcription and analysis to the cheaper settings ([#155](https://github.com/sapieonic/magick-agency/issues/155)) ([fa6170e](https://github.com/sapieonic/magick-agency/commit/fa6170ea8ccbb7ac9bd13edcd18ceeb575ce97d7))


### Bug Fixes

* unstick wrap-ups, keep hidden consoles connected, judge recordings by file length ([#153](https://github.com/sapieonic/magick-agency/issues/153)) ([a37547a](https://github.com/sapieonic/magick-agency/commit/a37547a2273d33ca2b9020024d74187b0289f1b3))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.38.0
    * @magick-agency/db bumped to 0.34.0
    * @magick-agency/domain bumped to 0.21.0
    * @magick-agency/observability bumped to 0.25.0
  * devDependencies
    * @magick-agency/report-renderer bumped to 0.6.8

## [0.42.0](https://github.com/sapieonic/magick-agency/compare/server-v0.41.0...server-v0.42.0) (2026-12-06)


### Features

* **server:** opt-in LLM cost controls, Anthropic analysis provider and fallback ([#149](https://github.com/sapieonic/magick-agency/issues/149)) ([a40cdfb](https://github.com/sapieonic/magick-agency/commit/a40cdfb859c33214b071e5d007e1a83b3d982439))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.37.0
    * @magick-agency/db bumped to 0.33.0
    * @magick-agency/domain bumped to 0.20.1
  * devDependencies
    * @magick-agency/report-renderer bumped to 0.6.7

## [0.41.0](https://github.com/sapieonic/magick-agency/compare/server-v0.40.0...server-v0.41.0) (2026-12-06)


### Features

* **domain,server,contracts,observability,super-admin:** predictive dialling phase 1: extension points, live estimates, brake, simulator and the go/no-go (PR1–PR14) ([#148](https://github.com/sapieonic/magick-agency/issues/148)) ([055c692](https://github.com/sapieonic/magick-agency/commit/055c6927648e02673ccd73977c1e90bed1860cbd))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.36.0
    * @magick-agency/db bumped to 0.32.1
    * @magick-agency/domain bumped to 0.20.0
    * @magick-agency/observability bumped to 0.24.0
  * devDependencies
    * @magick-agency/report-renderer bumped to 0.6.6

## [0.40.0](https://github.com/sapieonic/magick-agency/compare/server-v0.39.0...server-v0.40.0) (2026-12-05)


### Features

* **server,super-admin,console,contracts,db,observability:** Twilio as a third carrier, on the service's account and tenants' own, outbound and inbound (TW1–TW33) ([#144](https://github.com/sapieonic/magick-agency/issues/144)) ([9796cab](https://github.com/sapieonic/magick-agency/commit/9796cab33ab821f54b4d5337060cd5b8562daea1))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.35.0
    * @magick-agency/db bumped to 0.32.0
    * @magick-agency/domain bumped to 0.19.1
    * @magick-agency/observability bumped to 0.23.0
  * devDependencies
    * @magick-agency/report-renderer bumped to 0.6.5

## [0.39.0](https://github.com/sapieonic/magick-agency/compare/server-v0.38.0...server-v0.39.0) (2026-12-01)


### Features

* **server,console,contracts,db,e2e:** MagickVoice phase 3: automations live, signed events, events sweep ([#142](https://github.com/sapieonic/magick-agency/issues/142)) ([bcf4ffb](https://github.com/sapieonic/magick-agency/commit/bcf4ffbf4e00b8ebd785af8193f0df3be05bf1ac))
* **server,console,contracts,db:** link an account to MagickVoice, with the automation rules, run log and worker ([#139](https://github.com/sapieonic/magick-agency/issues/139)) ([29fb3b2](https://github.com/sapieonic/magick-agency/commit/29fb3b2807efe560b1b967f7936b0cd7e00917aa))
* **server:** WhatsApp after an outcome, through MagickVoice ([#141](https://github.com/sapieonic/magick-agency/issues/141)) ([295e18d](https://github.com/sapieonic/magick-agency/commit/295e18d6fbcd3215bb9bbbe1276c44a4ab12968d))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.34.0
    * @magick-agency/db bumped to 0.31.0
    * @magick-agency/domain bumped to 0.19.0
    * @magick-agency/observability bumped to 0.22.0
  * devDependencies
    * @magick-agency/report-renderer bumped to 0.6.4

## [0.38.0](https://github.com/sapieonic/magick-agency/compare/server-v0.37.0...server-v0.38.0) (2026-11-28)


### Features

* **console,server:** export the campaign call log with chosen analysis fields ([#136](https://github.com/sapieonic/magick-agency/issues/136)) ([33e4d15](https://github.com/sapieonic/magick-agency/commit/33e4d154ea580dcc6240e2d847023915dd3e340e))
* **server,console,contracts,domain,observability:** Team performance on Reports, how the whole team did on one campaign or all (TP1–TP20) ([#138](https://github.com/sapieonic/magick-agency/issues/138)) ([0f40623](https://github.com/sapieonic/magick-agency/commit/0f40623bbe22c148633410f57c00e006ccfb5a48))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.33.0
    * @magick-agency/db bumped to 0.30.1
    * @magick-agency/domain bumped to 0.18.0
    * @magick-agency/observability bumped to 0.21.0
  * devDependencies
    * @magick-agency/report-renderer bumped to 0.6.3

## [0.37.0](https://github.com/sapieonic/magick-agency/compare/server-v0.36.0...server-v0.37.0) (2026-11-26)


### Features

* **grafana:** default to the magickagency stack and route every alert to Slack ([#131](https://github.com/sapieonic/magick-agency/issues/131)) ([adbd052](https://github.com/sapieonic/magick-agency/commit/adbd0525828e0ef76cfdd726cc644e968e97b26c))

## [0.36.0](https://github.com/sapieonic/magick-agency/compare/server-v0.35.0...server-v0.36.0) (2026-11-26)


### Features

* **server,console,contracts:** customer upload accepts an Excel (.xlsx) workbook as well as CSV (IM8) ([#127](https://github.com/sapieonic/magick-agency/issues/127)) ([2e85fcc](https://github.com/sapieonic/magick-agency/commit/2e85fcc2f588248920971f2674c6ef1ea66190e9))
* **server,console,super-admin,contracts,db,observability,web-ui:** VoiceLink on tenants' own carrier accounts, with carrier account modes (CR1–CR15) ([#130](https://github.com/sapieonic/magick-agency/issues/130)) ([eebb67a](https://github.com/sapieonic/magick-agency/commit/eebb67ac8af7cb1418239fafce9cc3c73e248d9e))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.32.0
    * @magick-agency/db bumped to 0.30.0
    * @magick-agency/domain bumped to 0.17.1
    * @magick-agency/observability bumped to 0.20.0
  * devDependencies
    * @magick-agency/report-renderer bumped to 0.6.2

## [0.35.0](https://github.com/sapieonic/magick-agency/compare/server-v0.34.0...server-v0.35.0) (2026-11-24)


### Features

* **domain,server,db,console,contracts,observability:** abandonment grace per campaign (default 3 s), a Resume warning and answer-to-audio on the dashboard ([#124](https://github.com/sapieonic/magick-agency/issues/124)) ([9cf0280](https://github.com/sapieonic/magick-agency/commit/9cf02808fb1101b968791a2bb4129430be91a015))
* **server,console,mobile,contracts,domain:** More details under the agent station's customer card (AS20) ([#123](https://github.com/sapieonic/magick-agency/issues/123)) ([7fc1aa5](https://github.com/sapieonic/magick-agency/commit/7fc1aa58b09ab0475c02c733a9ce3e8e1dcf2714))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.31.0
    * @magick-agency/db bumped to 0.29.0
    * @magick-agency/domain bumped to 0.17.0
    * @magick-agency/observability bumped to 0.19.0
  * devDependencies
    * @magick-agency/report-renderer bumped to 0.6.1

## [0.34.0](https://github.com/sapieonic/magick-agency/compare/server-v0.33.0...server-v0.34.0) (2026-11-23)


### Features

* **server,console,mobile,contracts,db:** one call log for dialler, soft-phone and inbound calls, and "Every call must belong to a campaign" ([#120](https://github.com/sapieonic/magick-agency/issues/120)) ([9f4e07e](https://github.com/sapieonic/magick-agency/commit/9f4e07e60ff3468bf21a284c8369f1d6aa0e8f49))
* **server,console:** reusable campaign templates for organisations and accounts ([#118](https://github.com/sapieonic/magick-agency/issues/118)) ([4e94476](https://github.com/sapieonic/magick-agency/commit/4e94476d3b3845778d7283a477785d314c908c07))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.30.0
    * @magick-agency/db bumped to 0.28.0
    * @magick-agency/domain bumped to 0.16.0
  * devDependencies
    * @magick-agency/report-renderer bumped to 0.6.0

## [0.33.0](https://github.com/sapieonic/magick-agency/compare/server-v0.32.0...server-v0.33.0) (2026-11-22)


### Features

* **server,console:** end agent sessions forgotten offline after 2 hours (OS9) ([#116](https://github.com/sapieonic/magick-agency/issues/116)) ([8b2210e](https://github.com/sapieonic/magick-agency/commit/8b2210ecd7282118c0a4b6bfe1b5d2df8cc97700))

## [0.32.0](https://github.com/sapieonic/magick-agency/compare/server-v0.31.0...server-v0.32.0) (2026-11-21)


### Features

* **server,console,contracts,db:** archive draft and stopped campaigns, on their own screen ([#111](https://github.com/sapieonic/magick-agency/issues/111)) ([6f746d7](https://github.com/sapieonic/magick-agency/commit/6f746d75e177178f6ec75fac0e8bdd5e18579dc4))
* **server,console,contracts,domain,db,observability:** Compare agents, a metric-driven comparison of agents on Reports ([#113](https://github.com/sapieonic/magick-agency/issues/113)) ([f044649](https://github.com/sapieonic/magick-agency/commit/f044649d88410421bf526e855fd6943394137b76))
* **server,console,mobile,contracts,domain:** supervisors choose the customer card's facts, with per-campaign script keys (AS19) ([#114](https://github.com/sapieonic/magick-agency/issues/114)) ([5a55653](https://github.com/sapieonic/magick-agency/commit/5a556535f59d22f2cc60e67c61e93fec4340552f))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.29.0
    * @magick-agency/db bumped to 0.27.0
    * @magick-agency/domain bumped to 0.15.0
    * @magick-agency/observability bumped to 0.18.0
  * devDependencies
    * @magick-agency/report-renderer bumped to 0.5.1

## [0.31.0](https://github.com/sapieonic/magick-agency/compare/server-v0.30.0...server-v0.31.0) (2026-11-20)


### Features

* carry every package's version in logs, traces and metrics ([#108](https://github.com/sapieonic/magick-agency/issues/108)) ([5fd83eb](https://github.com/sapieonic/magick-agency/commit/5fd83eb938d40daa92fb1bfaa43bc9cc043c6b93))
* **server,console,mobile,contracts,db:** the agent station redesign, phases 0 to 2 ([#110](https://github.com/sapieonic/magick-agency/issues/110)) ([d3d50e2](https://github.com/sapieonic/magick-agency/commit/d3d50e295e377d42c4bb583dbce05e46dff89c92))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.28.0
    * @magick-agency/db bumped to 0.26.0
    * @magick-agency/domain bumped to 0.14.0
    * @magick-agency/observability bumped to 0.17.0
  * devDependencies
    * @magick-agency/report-renderer bumped to 0.5.0

## [0.30.0](https://github.com/sapieonic/magick-agency/compare/server-v0.29.0...server-v0.30.0) (2026-11-19)


### Features

* **console,server,contracts,db:** say when a call summary waits on the AI service, and transcribe cut-short recordings at most twice ([#104](https://github.com/sapieonic/magick-agency/issues/104)) ([7149546](https://github.com/sapieonic/magick-agency/commit/7149546e4dc846f8c89440248b5e9fa8e6ce7468))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.27.0
    * @magick-agency/db bumped to 0.25.0
    * @magick-agency/domain bumped to 0.13.1
  * devDependencies
    * @magick-agency/report-renderer bumped to 0.4.4

## [0.29.0](https://github.com/sapieonic/magick-agency/compare/server-v0.28.0...server-v0.29.0) (2026-11-19)


### Features

* **console,server,mobile:** the Live floor's Phase 3 ([#102](https://github.com/sapieonic/magick-agency/issues/102)) ([8ef92ac](https://github.com/sapieonic/magick-agency/commit/8ef92acfc0262adaa4a6c2af0771ef327eea824c))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.26.0
    * @magick-agency/db bumped to 0.24.0
    * @magick-agency/domain bumped to 0.13.0
    * @magick-agency/observability bumped to 0.16.0
  * devDependencies
    * @magick-agency/report-renderer bumped to 0.4.3

## [0.28.0](https://github.com/sapieonic/magick-agency/compare/server-v0.27.0...server-v0.28.0) (2026-11-19)


### Features

* **console,server:** rebuild the supervisor's Home as the Live floor ([#100](https://github.com/sapieonic/magick-agency/issues/100)) ([e15a179](https://github.com/sapieonic/magick-agency/commit/e15a1791a16333cbbc95c836765a8f726824ae55))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.25.0
    * @magick-agency/db bumped to 0.23.0
    * @magick-agency/domain bumped to 0.12.2
  * devDependencies
    * @magick-agency/report-renderer bumped to 0.4.2

## [0.27.0](https://github.com/sapieonic/magick-agency/compare/server-v0.26.0...server-v0.27.0) (2026-11-18)


### Features

* **server,db,observability:** say why the AI vendor refuses call analysis, and alert when it does not stop ([#96](https://github.com/sapieonic/magick-agency/issues/96)) ([915c51e](https://github.com/sapieonic/magick-agency/commit/915c51e2ebc46f9c0e988d3b06977d6d015a3d13))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/db bumped to 0.22.0
    * @magick-agency/observability bumped to 0.15.0

## [0.26.0](https://github.com/sapieonic/magick-agency/compare/server-v0.25.0...server-v0.26.0) (2026-11-17)


### Features

* **server,console,mobile:** live call listening for supervisors ([#94](https://github.com/sapieonic/magick-agency/issues/94)) ([53dbadc](https://github.com/sapieonic/magick-agency/commit/53dbadcc931827421960f5dda7ae0968d747746c))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.24.0
    * @magick-agency/db bumped to 0.21.0
    * @magick-agency/domain bumped to 0.12.1
    * @magick-agency/observability bumped to 0.14.0
  * devDependencies
    * @magick-agency/report-renderer bumped to 0.4.1

## [0.25.0](https://github.com/sapieonic/magick-agency/compare/server-v0.24.0...server-v0.25.0) (2026-11-16)


### Features

* **server,console,mobile,contracts,db,report-renderer:** honour recording off, promise to pay, Do Not Call scope, soft-phone results and a checked import ([#90](https://github.com/sapieonic/magick-agency/issues/90)) ([69c4ffc](https://github.com/sapieonic/magick-agency/commit/69c4ffc0816044abad051eba6f44199c2965a325))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.23.0
    * @magick-agency/db bumped to 0.20.0
    * @magick-agency/domain bumped to 0.12.0
    * @magick-agency/observability bumped to 0.13.0
  * devDependencies
    * @magick-agency/report-renderer bumped to 0.4.0

## [0.24.0](https://github.com/sapieonic/magick-agency/compare/server-v0.23.1...server-v0.24.0) (2026-11-15)


### Features

* **server,console,mobile:** show "Dialling a customer…" while a hidden dial rings ([#88](https://github.com/sapieonic/magick-agency/issues/88)) ([fc2527c](https://github.com/sapieonic/magick-agency/commit/fc2527c8ef15021d5ba7b44aff06f4c3a8b0b2fb))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.22.0
    * @magick-agency/db bumped to 0.19.2
    * @magick-agency/domain bumped to 0.11.1
  * devDependencies
    * @magick-agency/report-renderer bumped to 0.3.6

## [0.23.1](https://github.com/sapieonic/magick-agency/compare/server-v0.23.0...server-v0.23.1) (2026-11-14)


### Performance Improvements

* **server,db,observability:** database hygiene phase 1 ([#85](https://github.com/sapieonic/magick-agency/issues/85)) ([6da4476](https://github.com/sapieonic/magick-agency/commit/6da4476e1721b7069ace972fe6f0d04c55fe314d))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/db bumped to 0.19.1
    * @magick-agency/observability bumped to 0.12.1

## [0.23.0](https://github.com/sapieonic/magick-agency/compare/server-v0.22.0...server-v0.23.0) (2026-11-13)


### Features

* **server,mobile:** ring an away agent's phone for inbound calls (Mode B) ([#80](https://github.com/sapieonic/magick-agency/issues/80)) ([f3e2e53](https://github.com/sapieonic/magick-agency/commit/f3e2e53fd7ccbfb31c15de120f84fe01a4d06fdc))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.21.0
    * @magick-agency/db bumped to 0.19.0
    * @magick-agency/domain bumped to 0.11.0
    * @magick-agency/observability bumped to 0.12.0
  * devDependencies
    * @magick-agency/report-renderer bumped to 0.3.5

## [0.22.0](https://github.com/sapieonic/magick-agency/compare/server-v0.21.0...server-v0.22.0) (2026-11-12)


### Features

* **server,console,mobile,contracts,db:** one station per agent, on one device, across tenants ([#75](https://github.com/sapieonic/magick-agency/issues/75)) ([35a7608](https://github.com/sapieonic/magick-agency/commit/35a7608ff98bd938c2a2387daf51e711679d4bc7))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.20.0
    * @magick-agency/db bumped to 0.18.0
    * @magick-agency/domain bumped to 0.10.1
  * devDependencies
    * @magick-agency/report-renderer bumped to 0.3.4

## [0.21.0](https://github.com/sapieonic/magick-agency/compare/server-v0.20.0...server-v0.21.0) (2026-11-12)


### ⚠ BREAKING CHANGES

* **console,server,contracts,db,mobile:** AgencyHomeCampaign drops callbacks_overdue for allocation, staffing, today and settings.

### Features

* **console,server,contracts,db,mobile:** one console shell with Home, a Settings hub and one search ([#76](https://github.com/sapieonic/magick-agency/issues/76)) ([71960ed](https://github.com/sapieonic/magick-agency/commit/71960ed438e219fd63e922066af0b41b84cc8b79))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.19.0
    * @magick-agency/db bumped to 0.17.0
    * @magick-agency/domain bumped to 0.10.0
  * devDependencies
    * @magick-agency/report-renderer bumped to 0.3.3

## [0.20.0](https://github.com/sapieonic/magick-agency/compare/server-v0.19.0...server-v0.20.0) (2026-11-11)


### Features

* **server,console,contracts,db:** combine up to three columns into one roster duplicate key ([#69](https://github.com/sapieonic/magick-agency/issues/69)) ([bd606ad](https://github.com/sapieonic/magick-agency/commit/bd606ad0b911c395ce254f1b4e3f2bb3f87ab326))
* **server,mobile,contracts,console:** take inbound calls on the agent app's station ([#71](https://github.com/sapieonic/magick-agency/issues/71)) ([bff4694](https://github.com/sapieonic/magick-agency/commit/bff4694127b18ad53d41c873f3081c175196bf52))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.18.0
    * @magick-agency/db bumped to 0.16.0
    * @magick-agency/domain bumped to 0.9.0
    * @magick-agency/observability bumped to 0.11.0
  * devDependencies
    * @magick-agency/report-renderer bumped to 0.3.2

## [0.19.0](https://github.com/sapieonic/magick-agency/compare/server-v0.18.0...server-v0.19.0) (2026-11-10)


### Features

* **server,console,super-admin,contracts,db,domain,observability,mobile:** inbound calls on Plivo numbers, with sticky agents, a team queue and Missed calls ([#66](https://github.com/sapieonic/magick-agency/issues/66)) ([851a9a8](https://github.com/sapieonic/magick-agency/commit/851a9a88dade52ce09cc020ff0f048dd1ac1ab4c))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.17.0
    * @magick-agency/db bumped to 0.15.0
    * @magick-agency/domain bumped to 0.8.0
    * @magick-agency/observability bumped to 0.10.0
  * devDependencies
    * @magick-agency/report-renderer bumped to 0.3.1

## [0.18.0](https://github.com/sapieonic/magick-agency/compare/server-v0.17.0...server-v0.18.0) (2026-11-09)


### Features

* **server,report-renderer:** Terraform builds the report renderer, publishes its Chromium layer and keeps the callback secret in SSM ([#62](https://github.com/sapieonic/magick-agency/issues/62)) ([9790275](https://github.com/sapieonic/magick-agency/commit/9790275a273c8b7f5536c7801810dbb0918dcb50))


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @magick-agency/report-renderer bumped to 0.3.0

## [0.17.0](https://github.com/sapieonic/magick-agency/compare/server-v0.16.0...server-v0.17.0) (2026-11-09)


### Features

* **server,console,report-renderer,contracts,db,web-ui,observability:** agent, campaign and account reports as PDF and Excel ([#60](https://github.com/sapieonic/magick-agency/issues/60)) ([9506c81](https://github.com/sapieonic/magick-agency/commit/9506c81f33fae5a8d0ce56fb885b63857fa462c3))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.16.0
    * @magick-agency/db bumped to 0.14.0
    * @magick-agency/domain bumped to 0.7.1
    * @magick-agency/observability bumped to 0.9.0
  * devDependencies
    * @magick-agency/report-renderer bumped to 0.2.0

## [0.16.0](https://github.com/sapieonic/magick-agency/compare/server-v0.15.0...server-v0.16.0) (2026-11-07)


### Features

* **server,console,contracts,db,domain:** automatic outcomes for unanswered calls ([#58](https://github.com/sapieonic/magick-agency/issues/58)) ([7879bfc](https://github.com/sapieonic/magick-agency/commit/7879bfcf1e9742f8613c5420163ec8c536fe1ae3))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.15.0
    * @magick-agency/db bumped to 0.13.0
    * @magick-agency/domain bumped to 0.7.0

## [0.15.0](https://github.com/sapieonic/magick-agency/compare/server-v0.14.0...server-v0.15.0) (2026-11-07)


### Features

* **server,console,super-admin,contracts,db,mobile:** Plivo on tenants' own carrier accounts ([#56](https://github.com/sapieonic/magick-agency/issues/56)) ([1b3384a](https://github.com/sapieonic/magick-agency/commit/1b3384a05e9906efec2e9be5631f192115d4cd4e))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.14.0
    * @magick-agency/db bumped to 0.12.0
    * @magick-agency/domain bumped to 0.6.0
    * @magick-agency/observability bumped to 0.8.0

## [0.14.0](https://github.com/sapieonic/magick-agency/compare/server-v0.13.0...server-v0.14.0) (2026-11-07)


### Features

* **server,console,contracts,db:** dedicated caller ID per agent on a campaign ([#51](https://github.com/sapieonic/magick-agency/issues/51)) ([0d89c15](https://github.com/sapieonic/magick-agency/commit/0d89c15844269ce446cc77075c3423f0cf604c5c))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.13.0
    * @magick-agency/db bumped to 0.11.0
    * @magick-agency/domain bumped to 0.5.1
    * @magick-agency/observability bumped to 0.7.0

## [0.13.0](https://github.com/sapieonic/magick-agency/compare/server-v0.12.0...server-v0.13.0) (2026-11-07)


### Features

* **server,console,mobile:** customer history, one number across the tenant's campaigns ([#50](https://github.com/sapieonic/magick-agency/issues/50)) ([d1c9f78](https://github.com/sapieonic/magick-agency/commit/d1c9f786476a8f287248126ff98c93a9458aab9e))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.12.0
    * @magick-agency/db bumped to 0.10.0
    * @magick-agency/domain bumped to 0.5.0

## [0.12.0](https://github.com/sapieonic/magick-agency/compare/server-v0.11.0...server-v0.12.0) (2026-11-06)


### Features

* **console,server:** scope console URLs to their tenant and account ([#48](https://github.com/sapieonic/magick-agency/issues/48)) ([d29d2fa](https://github.com/sapieonic/magick-agency/commit/d29d2faf7d478425a7e0c392f1d0137a2417e935))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.11.0
    * @magick-agency/db bumped to 0.9.1
    * @magick-agency/domain bumped to 0.4.5

## [0.11.0](https://github.com/sapieonic/magick-agency/compare/server-v0.10.0...server-v0.11.0) (2026-11-05)


### Features

* **server,console,super-admin,contracts:** create accounts from the console and super-admin ([#46](https://github.com/sapieonic/magick-agency/issues/46)) ([853e1c2](https://github.com/sapieonic/magick-agency/commit/853e1c21bf62e3019bb85c80f305a1fe5e0b3400))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.10.0
    * @magick-agency/db bumped to 0.9.0
    * @magick-agency/domain bumped to 0.4.4

## [0.10.0](https://github.com/sapieonic/magick-agency/compare/server-v0.9.0...server-v0.10.0) (2026-11-05)


### ⚠ BREAKING CHANGES

* **server,console,db,contracts:** several running campaigns per account ([#44](https://github.com/sapieonic/magick-agency/issues/44))

### Features

* **server,console,db,contracts:** several running campaigns per account ([#44](https://github.com/sapieonic/magick-agency/issues/44)) ([da33207](https://github.com/sapieonic/magick-agency/commit/da33207080d817c58eb63d7cdf7c4d8a310ac7f9))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.9.0
    * @magick-agency/db bumped to 0.8.0
    * @magick-agency/domain bumped to 0.4.3
    * @magick-agency/observability bumped to 0.6.0

## [0.9.0](https://github.com/sapieonic/magick-agency/compare/server-v0.8.0...server-v0.9.0) (2026-11-05)


### Features

* **console,contracts:** set the abandonment ceiling by dragging a line on the meter ([#42](https://github.com/sapieonic/magick-agency/issues/42)) ([1bd8002](https://github.com/sapieonic/magick-agency/commit/1bd80029b4c989c6c3afc43eafdbaf5f75f97bc1))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.8.0
    * @magick-agency/db bumped to 0.7.1
    * @magick-agency/domain bumped to 0.4.2

## [0.8.0](https://github.com/sapieonic/magick-agency/compare/server-v0.7.1...server-v0.8.0) (2026-11-05)


### Features

* **server,console,mobile,db,contracts:** campaign insights page ([#39](https://github.com/sapieonic/magick-agency/issues/39)) ([2183301](https://github.com/sapieonic/magick-agency/commit/2183301fdb6d384839a3af359de0740bfcd742de))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.7.0
    * @magick-agency/db bumped to 0.7.0
    * @magick-agency/domain bumped to 0.4.1
    * @magick-agency/observability bumped to 0.5.0

## [0.7.1](https://github.com/sapieonic/magick-agency/compare/server-v0.7.0...server-v0.7.1) (2026-11-04)


### Bug Fixes

* **server:** stop the flaky server integration failures ([#37](https://github.com/sapieonic/magick-agency/issues/37)) ([848705e](https://github.com/sapieonic/magick-agency/commit/848705e5e8e40f7ce87586dc42986095d3900139))

## [0.7.0](https://github.com/sapieonic/magick-agency/compare/server-v0.6.0...server-v0.7.0) (2026-11-04)


### Features

* **server:** serve the API on its own host ([#36](https://github.com/sapieonic/magick-agency/issues/36)) ([1beb73c](https://github.com/sapieonic/magick-agency/commit/1beb73c7e9cee6e3dbeefdf767f883493cf9b654))

## [0.6.0](https://github.com/sapieonic/magick-agency/compare/server-v0.5.0...server-v0.6.0) (2026-11-04)


### Features

* **server,console,mobile,contracts,db,domain:** contact assignment, My contacts and agent retry ([#33](https://github.com/sapieonic/magick-agency/issues/33)) ([38aea1b](https://github.com/sapieonic/magick-agency/commit/38aea1b1d660a56c2f9d25885511f391dbd4905c))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.6.0
    * @magick-agency/db bumped to 0.6.0
    * @magick-agency/domain bumped to 0.4.0
    * @magick-agency/observability bumped to 0.4.0

## [0.5.0](https://github.com/sapieonic/magick-agency/compare/server-v0.4.0...server-v0.5.0) (2026-11-03)


### Features

* **server,console,mobile,contracts,db,domain:** redial the same customer from the wrap-up screen ([#31](https://github.com/sapieonic/magick-agency/issues/31)) ([a3cf3ae](https://github.com/sapieonic/magick-agency/commit/a3cf3aef0c5c34833be7f1c000dbec88570d758e))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.5.0
    * @magick-agency/db bumped to 0.5.0
    * @magick-agency/domain bumped to 0.3.0

## [0.4.0](https://github.com/sapieonic/magick-agency/compare/server-v0.3.0...server-v0.4.0) (2026-11-03)


### Features

* **server,console:** carry 400–500 simultaneous calls on one host ([#29](https://github.com/sapieonic/magick-agency/issues/29)) ([16ebb23](https://github.com/sapieonic/magick-agency/commit/16ebb233721a8bd6aedb05f795005fdb95fd845c))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.4.0
    * @magick-agency/db bumped to 0.4.0
    * @magick-agency/domain bumped to 0.2.2
    * @magick-agency/observability bumped to 0.3.0

## [0.3.0](https://github.com/sapieonic/magick-agency/compare/server-v0.2.0...server-v0.3.0) (2026-11-02)


### Features

* **server,console:** choose the column a roster upload checks for duplicates ([#27](https://github.com/sapieonic/magick-agency/issues/27)) ([1cf6327](https://github.com/sapieonic/magick-agency/commit/1cf6327200c3fd8be0c4328e17cde83ac54bab93))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.3.0
    * @magick-agency/db bumped to 0.3.0
    * @magick-agency/domain bumped to 0.2.1

## [0.2.0](https://github.com/sapieonic/magick-agency/compare/server-v0.1.0...server-v0.2.0) (2026-11-01)


### ⚠ BREAKING CHANGES

* **server,console,super-admin:** an account_admin, tenant_admin or tenant_owner invitation can no longer be accepted from a sign-in on a different email address.

### Features

* **mobile,server:** agent mobile app V1 with the soft phone, and its server support ([#22](https://github.com/sapieonic/magick-agency/issues/22)) ([61fa54b](https://github.com/sapieonic/magick-agency/commit/61fa54ba8f172daca8a1cdce50a99f70c0b5ba7e))
* **server,console:** soft phone: ad hoc dialing, campaign-tagged outcomes and call fields, switch from a running campaign ([#21](https://github.com/sapieonic/magick-agency/issues/21)) ([335ffce](https://github.com/sapieonic/magick-agency/commit/335ffce169082af4cddebf7640d70c371262cd29))


### Bug Fixes

* **server,console,super-admin:** send invite emails to every invited role ([#20](https://github.com/sapieonic/magick-agency/issues/20)) ([c9fd548](https://github.com/sapieonic/magick-agency/commit/c9fd5481ab6eb09509dea2905953efd7409a5005))
* **server:** load, soak and scenario suites for a full floor, and 11 defects they found ([#18](https://github.com/sapieonic/magick-agency/issues/18)) ([f6e0dfa](https://github.com/sapieonic/magick-agency/commit/f6e0dfa4f261e5468c726df875517f0417a1eb6d))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.2.0
    * @magick-agency/db bumped to 0.2.0
    * @magick-agency/domain bumped to 0.2.0
    * @magick-agency/observability bumped to 0.2.0
