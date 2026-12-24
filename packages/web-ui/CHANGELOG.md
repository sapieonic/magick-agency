# Changelog

## [0.10.0](https://github.com/sapieonic/magick-agency/compare/web-ui-v0.9.0...web-ui-v0.10.0) (2026-12-24)


### Features

* **console,super-admin,web-ui,server,db:** fix the erase timeout, show or hide passwords, light or dark on the agent's menu, and clearer call history ([#198](https://github.com/sapieonic/magick-agency/issues/198)) ([103a7c8](https://github.com/sapieonic/magick-agency/commit/103a7c8e63c1fa251a4cecabe1c785ba5701addb))

## [0.9.0](https://github.com/sapieonic/magick-agency/compare/web-ui-v0.8.0...web-ui-v0.9.0) (2026-12-22)


### Features

* **server,console,super-admin,contracts:** choose at erase time whether to block the number ([#195](https://github.com/sapieonic/magick-agency/issues/195)) ([a169af6](https://github.com/sapieonic/magick-agency/commit/a169af65abc9bb16ecee8ba422a39982d50cd2ed))

## [0.8.0](https://github.com/sapieonic/magick-agency/compare/web-ui-v0.7.0...web-ui-v0.8.0) (2026-12-20)


### ⚠ BREAKING CHANGES

* **server,console,super-admin,mobile,db,contracts,aws,docker:** a deployment that never set AGENCY_RETENTION_DAYS now deletes customer data older than 180 days on its first purge.

### Features

* **web-ui,console,super-admin,mobile,server:** Newsprint palettes, generated app colours and Call coming on Live floor (B29, LF42) ([#181](https://github.com/sapieonic/magick-agency/issues/181)) ([b921c15](https://github.com/sapieonic/magick-agency/commit/b921c159c8001c3bc85c8f91fbcbc2eb8acf49f0))


### Bug Fixes

* **server,console,super-admin,mobile,db,contracts,aws,docker:** close the 35 findings of the 2026-12-19 security audit ([#185](https://github.com/sapieonic/magick-agency/issues/185)) ([56bc8c3](https://github.com/sapieonic/magick-agency/commit/56bc8c3f3725701822932ff0bbdd92b4ab41171b))

## [0.7.0](https://github.com/sapieonic/magick-agency/compare/web-ui-v0.6.0...web-ui-v0.7.0) (2026-12-17)


### ⚠ BREAKING CHANGES

* **server,contracts,db:** agency_calls.status, the attempt outcome, the release reason and the manual call's outcome and end reason have a new value, `unreachable`. A client that switches on them must handle it (the console and the mobile app here do).

### Features

* **server,contracts,db:** a switched-off phone gets its own outcome, and every call keeps the carrier's cause ([#171](https://github.com/sapieonic/magick-agency/issues/171)) ([6219d70](https://github.com/sapieonic/magick-agency/commit/6219d704ca4751c75c7e1e3e624217a7adf8e711))

## [0.6.0](https://github.com/sapieonic/magick-agency/compare/web-ui-v0.5.0...web-ui-v0.6.0) (2026-12-01)


### Features

* **server:** WhatsApp after an outcome, through MagickVoice ([#141](https://github.com/sapieonic/magick-agency/issues/141)) ([295e18d](https://github.com/sapieonic/magick-agency/commit/295e18d6fbcd3215bb9bbbe1276c44a4ab12968d))

## [0.5.0](https://github.com/sapieonic/magick-agency/compare/web-ui-v0.4.0...web-ui-v0.5.0) (2026-11-26)


### Features

* **server,console,super-admin,contracts,db,observability,web-ui:** VoiceLink on tenants' own carrier accounts, with carrier account modes (CR1–CR15) ([#130](https://github.com/sapieonic/magick-agency/issues/130)) ([eebb67a](https://github.com/sapieonic/magick-agency/commit/eebb67ac8af7cb1418239fafce9cc3c73e248d9e))

## [0.4.0](https://github.com/sapieonic/magick-agency/compare/web-ui-v0.3.1...web-ui-v0.4.0) (2026-11-20)


### Features

* carry every package's version in logs, traces and metrics ([#108](https://github.com/sapieonic/magick-agency/issues/108)) ([5fd83eb](https://github.com/sapieonic/magick-agency/commit/5fd83eb938d40daa92fb1bfaa43bc9cc043c6b93))
* **server,console,mobile,contracts,db:** the agent station redesign, phases 0 to 2 ([#110](https://github.com/sapieonic/magick-agency/issues/110)) ([d3d50e2](https://github.com/sapieonic/magick-agency/commit/d3d50e295e377d42c4bb583dbce05e46dff89c92))

## [0.3.1](https://github.com/sapieonic/magick-agency/compare/web-ui-v0.3.0...web-ui-v0.3.1) (2026-11-16)


### Bug Fixes

* **console,web-ui:** distinguish the two Connected counts on campaign insights ([#92](https://github.com/sapieonic/magick-agency/issues/92)) ([32ab7f1](https://github.com/sapieonic/magick-agency/commit/32ab7f175b64ad14a7d5a605548030e6a2133e80))

## [0.3.0](https://github.com/sapieonic/magick-agency/compare/web-ui-v0.2.0...web-ui-v0.3.0) (2026-11-09)


### Features

* **server,console,report-renderer,contracts,db,web-ui,observability:** agent, campaign and account reports as PDF and Excel ([#60](https://github.com/sapieonic/magick-agency/issues/60)) ([9506c81](https://github.com/sapieonic/magick-agency/commit/9506c81f33fae5a8d0ce56fb885b63857fa462c3))

## [0.2.0](https://github.com/sapieonic/magick-agency/compare/web-ui-v0.1.0...web-ui-v0.2.0) (2026-11-07)


### Features

* **server,console,super-admin,contracts,db,mobile:** Plivo on tenants' own carrier accounts ([#56](https://github.com/sapieonic/magick-agency/issues/56)) ([1b3384a](https://github.com/sapieonic/magick-agency/commit/1b3384a05e9906efec2e9be5631f192115d4cd4e))
