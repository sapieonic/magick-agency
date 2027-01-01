# Changelog

## [0.51.0](https://github.com/sapieonic/magick-agency/compare/console-v0.50.1...console-v0.51.0) (2027-01-01)


### Features

* **server,console,db,contracts:** refuse a campaign name already used in the account ([#209](https://github.com/sapieonic/magick-agency/issues/209)) ([bab9371](https://github.com/sapieonic/magick-agency/commit/bab937126c09dc18b0a60399e708eeeea28d9bed))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.47.0
    * @magick-agency/domain bumped to 0.26.1

## [0.50.1](https://github.com/sapieonic/magick-agency/compare/console-v0.50.0...console-v0.50.1) (2026-12-31)


### Bug Fixes

* **console:** make the search box's Esc marker a button that closes it ([#207](https://github.com/sapieonic/magick-agency/issues/207)) ([a2e8251](https://github.com/sapieonic/magick-agency/commit/a2e8251a378f6ae03785774c687999f178775267))

## [0.50.0](https://github.com/sapieonic/magick-agency/compare/console-v0.49.0...console-v0.50.0) (2026-12-26)


### Features

* **server,console,domain,db,contracts:** run a MagickVoice automation after each campaign call ([#200](https://github.com/sapieonic/magick-agency/issues/200)) ([f3c941f](https://github.com/sapieonic/magick-agency/commit/f3c941fc0a47b7a5b7dd061bdb7aa4f87df164a3))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.46.0
    * @magick-agency/domain bumped to 0.26.0

## [0.49.0](https://github.com/sapieonic/magick-agency/compare/console-v0.48.0...console-v0.49.0) (2026-12-24)


### Features

* **console,super-admin,web-ui,server,db:** fix the erase timeout, show or hide passwords, light or dark on the agent's menu, and clearer call history ([#198](https://github.com/sapieonic/magick-agency/issues/198)) ([103a7c8](https://github.com/sapieonic/magick-agency/commit/103a7c8e63c1fa251a4cecabe1c785ba5701addb))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/web-ui bumped to 0.10.0

## [0.48.0](https://github.com/sapieonic/magick-agency/compare/console-v0.47.2...console-v0.48.0) (2026-12-22)


### Features

* **server,console,super-admin,contracts:** choose at erase time whether to block the number ([#195](https://github.com/sapieonic/magick-agency/issues/195)) ([a169af6](https://github.com/sapieonic/magick-agency/commit/a169af65abc9bb16ecee8ba422a39982d50cd2ed))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.45.0
    * @magick-agency/domain bumped to 0.25.3
    * @magick-agency/web-ui bumped to 0.9.0

## [0.47.2](https://github.com/sapieonic/magick-agency/compare/console-v0.47.1...console-v0.47.2) (2026-12-21)


### Bug Fixes

* **console:** bring the station ring back when the cue volume is raised mid-ring ([#193](https://github.com/sapieonic/magick-agency/issues/193)) ([3a1e220](https://github.com/sapieonic/magick-agency/commit/3a1e2208af7b5c737606ddedc8763dafd4e1a268))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.44.0
    * @magick-agency/domain bumped to 0.25.2

## [0.47.1](https://github.com/sapieonic/magick-agency/compare/console-v0.47.0...console-v0.47.1) (2026-12-20)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/domain bumped to 0.25.1

## [0.47.0](https://github.com/sapieonic/magick-agency/compare/console-v0.46.0...console-v0.47.0) (2026-12-20)


### ⚠ BREAKING CHANGES

* **server,console,super-admin,mobile,db,contracts,aws,docker:** a deployment that never set AGENCY_RETENTION_DAYS now deletes customer data older than 180 days on its first purge.

### Features

* **console,mobile:** ringback while the agent's own power dial rings (AS25) ([#183](https://github.com/sapieonic/magick-agency/issues/183)) ([7653022](https://github.com/sapieonic/magick-agency/commit/7653022526db410fc420ab1a569b0fb8156b0018))
* **server,console,contracts:** My calls for agents: outcome filter, Play and a customer's calls (CL61–CL65) ([#184](https://github.com/sapieonic/magick-agency/issues/184)) ([bfbe604](https://github.com/sapieonic/magick-agency/commit/bfbe60402befee3ea7e257465fcd2f3088741952))
* **web-ui,console,super-admin,mobile,server:** Newsprint palettes, generated app colours and Call coming on Live floor (B29, LF42) ([#181](https://github.com/sapieonic/magick-agency/issues/181)) ([b921c15](https://github.com/sapieonic/magick-agency/commit/b921c159c8001c3bc85c8f91fbcbc2eb8acf49f0))


### Bug Fixes

* **server,console,super-admin,mobile,db,contracts,aws,docker:** close the 35 findings of the 2026-12-19 security audit ([#185](https://github.com/sapieonic/magick-agency/issues/185)) ([56bc8c3](https://github.com/sapieonic/magick-agency/commit/56bc8c3f3725701822932ff0bbdd92b4ab41171b))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.43.0
    * @magick-agency/domain bumped to 0.25.0
    * @magick-agency/web-ui bumped to 0.8.0

## [0.46.0](https://github.com/sapieonic/magick-agency/compare/console-v0.45.0...console-v0.46.0) (2026-12-18)


### Features

* **console,server:** choose per campaign what agents can see ([#176](https://github.com/sapieonic/magick-agency/issues/176)) ([c1e6e0b](https://github.com/sapieonic/magick-agency/commit/c1e6e0ba569c7dc5672ef21572c262e0e03a28b2))
* **console,server:** choose which accounts use each phone number ([#175](https://github.com/sapieonic/magick-agency/issues/175)) ([0b1f71e](https://github.com/sapieonic/magick-agency/commit/0b1f71ec726c2c20295a390ce4004dfa34d7c54e))
* **console,server:** rename accounts and choose which accounts each member opens ([#174](https://github.com/sapieonic/magick-agency/issues/174)) ([d188b52](https://github.com/sapieonic/magick-agency/commit/d188b523699be9aa1580ebecc18b14de0a1159ba))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.42.0
    * @magick-agency/domain bumped to 0.24.0

## [0.45.0](https://github.com/sapieonic/magick-agency/compare/console-v0.44.0...console-v0.45.0) (2026-12-17)


### ⚠ BREAKING CHANGES

* **server,contracts,db:** agency_calls.status, the attempt outcome, the release reason and the manual call's outcome and end reason have a new value, `unreachable`. A client that switches on them must handle it (the console and the mobile app here do).

### Features

* **console,mobile,server:** a call-coming tone, and a campaign setting to turn call tones off ([#173](https://github.com/sapieonic/magick-agency/issues/173)) ([513a3a3](https://github.com/sapieonic/magick-agency/commit/513a3a3db39a1e4984d87a336930dd639842b7c6))
* **server,contracts,db:** a switched-off phone gets its own outcome, and every call keeps the carrier's cause ([#171](https://github.com/sapieonic/magick-agency/issues/171)) ([6219d70](https://github.com/sapieonic/magick-agency/commit/6219d704ca4751c75c7e1e3e624217a7adf8e711))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.41.0
    * @magick-agency/domain bumped to 0.23.0
    * @magick-agency/web-ui bumped to 0.7.0

## [0.44.0](https://github.com/sapieonic/magick-agency/compare/console-v0.43.1...console-v0.44.0) (2026-12-14)


### Features

* **console:** link a campaign's Callbacks tab to its callbacks list ([#164](https://github.com/sapieonic/magick-agency/issues/164)) ([25d3ad5](https://github.com/sapieonic/magick-agency/commit/25d3ad5d607695715c43f781ca50b1de60c707e1))


### Bug Fixes

* **console:** drop the press-save banner once a save is refused for good ([#169](https://github.com/sapieonic/magick-agency/issues/169)) ([8da41a4](https://github.com/sapieonic/magick-agency/commit/8da41a4ee5a4eefa47411f72e4deaea38fcb6133))
* **server,console,contracts:** hide the AI vendor and model on call summaries ([#168](https://github.com/sapieonic/magick-agency/issues/168)) ([d14e2a7](https://github.com/sapieonic/magick-agency/commit/d14e2a73aa8829091cc86232299c8ccb888501a3))
* **server,console:** let unassign return exhausted contacts to the pool ([#166](https://github.com/sapieonic/magick-agency/issues/166)) ([eb45934](https://github.com/sapieonic/magick-agency/commit/eb45934631b27a08885a84fd15bf24426c3699bf))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.40.1
    * @magick-agency/domain bumped to 0.22.2

## [0.43.1](https://github.com/sapieonic/magick-agency/compare/console-v0.43.0...console-v0.43.1) (2026-12-13)


### Bug Fixes

* **console,mobile:** say a call is not saved yet when its wrap-up time is over ([#163](https://github.com/sapieonic/magick-agency/issues/163)) ([c117a66](https://github.com/sapieonic/magick-agency/commit/c117a6600b4a37eb6674c1680e2cc249fae32ae0))

## [0.43.0](https://github.com/sapieonic/magick-agency/compare/console-v0.42.0...console-v0.43.0) (2026-12-13)


### Features

* **console:** the duplicates chip names what was checked and leads to Check duplicates on ([#159](https://github.com/sapieonic/magick-agency/issues/159)) ([47c2544](https://github.com/sapieonic/magick-agency/commit/47c2544e18db59274e81f7cb42dcbdfd46772fcf))
* **server,console,contracts,db:** retry a call's failed summary, one call or a list's, for supervisors ([#161](https://github.com/sapieonic/magick-agency/issues/161)) ([4e83eaa](https://github.com/sapieonic/magick-agency/commit/4e83eaa7c9876794099e95b0ee74c63e8cd88758))
* **server,console,super-admin,mobile,contracts,db:** put an organisation's account on hold (tenant access phase 1) ([#162](https://github.com/sapieonic/magick-agency/issues/162)) ([bb20290](https://github.com/sapieonic/magick-agency/commit/bb202903043cf1a7d704a9c033a9caacb1a0a1e1))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.40.0
    * @magick-agency/domain bumped to 0.22.1

## [0.42.0](https://github.com/sapieonic/magick-agency/compare/console-v0.41.0...console-v0.42.0) (2026-12-12)


### Features

* **server,console,contracts,mobile,db,e2e:** predictive dialling phase 3: choose the mode in the console, monitor it, the station and app, answering-machine detection ([#156](https://github.com/sapieonic/magick-agency/issues/156)) ([9269107](https://github.com/sapieonic/magick-agency/commit/9269107b1cf1151582420cdfb460752edbb4a7d2))


### Bug Fixes

* **console:** say why Change columns has gone once the customers are added ([#158](https://github.com/sapieonic/magick-agency/issues/158)) ([566ba8b](https://github.com/sapieonic/magick-agency/commit/566ba8b5531d6c4e8dffae559e7828faa5d151aa))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.39.0
    * @magick-agency/domain bumped to 0.22.0

## [0.41.0](https://github.com/sapieonic/magick-agency/compare/console-v0.40.2...console-v0.41.0) (2026-12-07)


### Features

* **server,console,contracts,domain,db,observability:** predictive dialling phase 2: ring first, pick the agent at the answer, the brake live, behind agency_predictive_enabled ([#152](https://github.com/sapieonic/magick-agency/issues/152)) ([8838158](https://github.com/sapieonic/magick-agency/commit/8838158628646f3b242fe204591fb1f480f92706))


### Bug Fixes

* unstick wrap-ups, keep hidden consoles connected, judge recordings by file length ([#153](https://github.com/sapieonic/magick-agency/issues/153)) ([a37547a](https://github.com/sapieonic/magick-agency/commit/a37547a2273d33ca2b9020024d74187b0289f1b3))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.38.0
    * @magick-agency/domain bumped to 0.21.0

## [0.40.2](https://github.com/sapieonic/magick-agency/compare/console-v0.40.1...console-v0.40.2) (2026-12-06)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.37.0
    * @magick-agency/domain bumped to 0.20.1

## [0.40.1](https://github.com/sapieonic/magick-agency/compare/console-v0.40.0...console-v0.40.1) (2026-12-06)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.36.0
    * @magick-agency/domain bumped to 0.20.0

## [0.40.0](https://github.com/sapieonic/magick-agency/compare/console-v0.39.0...console-v0.40.0) (2026-12-05)


### Features

* **server,super-admin,console,contracts,db,observability:** Twilio as a third carrier, on the service's account and tenants' own, outbound and inbound (TW1–TW33) ([#144](https://github.com/sapieonic/magick-agency/issues/144)) ([9796cab](https://github.com/sapieonic/magick-agency/commit/9796cab33ab821f54b4d5337060cd5b8562daea1))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.35.0
    * @magick-agency/domain bumped to 0.19.1

## [0.39.0](https://github.com/sapieonic/magick-agency/compare/console-v0.38.0...console-v0.39.0) (2026-12-05)


### Features

* **console:** agent account menu with sign out and account switching ([#145](https://github.com/sapieonic/magick-agency/issues/145)) ([e2e6d47](https://github.com/sapieonic/magick-agency/commit/e2e6d47bca0f886b6393453e727c82137f47aa78))

## [0.38.0](https://github.com/sapieonic/magick-agency/compare/console-v0.37.0...console-v0.38.0) (2026-12-01)


### Features

* **server,console,contracts,db,e2e:** MagickVoice phase 3: automations live, signed events, events sweep ([#142](https://github.com/sapieonic/magick-agency/issues/142)) ([bcf4ffb](https://github.com/sapieonic/magick-agency/commit/bcf4ffbf4e00b8ebd785af8193f0df3be05bf1ac))
* **server,console,contracts,db:** link an account to MagickVoice, with the automation rules, run log and worker ([#139](https://github.com/sapieonic/magick-agency/issues/139)) ([29fb3b2](https://github.com/sapieonic/magick-agency/commit/29fb3b2807efe560b1b967f7936b0cd7e00917aa))
* **server:** WhatsApp after an outcome, through MagickVoice ([#141](https://github.com/sapieonic/magick-agency/issues/141)) ([295e18d](https://github.com/sapieonic/magick-agency/commit/295e18d6fbcd3215bb9bbbe1276c44a4ab12968d))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.34.0
    * @magick-agency/domain bumped to 0.19.0
    * @magick-agency/web-ui bumped to 0.6.0

## [0.37.0](https://github.com/sapieonic/magick-agency/compare/console-v0.36.0...console-v0.37.0) (2026-11-28)


### Features

* **console,server:** export the campaign call log with chosen analysis fields ([#136](https://github.com/sapieonic/magick-agency/issues/136)) ([33e4d15](https://github.com/sapieonic/magick-agency/commit/33e4d154ea580dcc6240e2d847023915dd3e340e))
* **server,console,contracts,domain,observability:** Team performance on Reports, how the whole team did on one campaign or all (TP1–TP20) ([#138](https://github.com/sapieonic/magick-agency/issues/138)) ([0f40623](https://github.com/sapieonic/magick-agency/commit/0f40623bbe22c148633410f57c00e006ccfb5a48))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.33.0
    * @magick-agency/domain bumped to 0.18.0

## [0.36.0](https://github.com/sapieonic/magick-agency/compare/console-v0.35.0...console-v0.36.0) (2026-11-26)


### Features

* **console,mobile:** Need help on every soft phone screen, a message vibration, floor assist telemetry (LF39) ([#126](https://github.com/sapieonic/magick-agency/issues/126)) ([882633b](https://github.com/sapieonic/magick-agency/commit/882633b4d0decd12dc7a4d783912a6fb20918332))
* **server,console,contracts:** customer upload accepts an Excel (.xlsx) workbook as well as CSV (IM8) ([#127](https://github.com/sapieonic/magick-agency/issues/127)) ([2e85fcc](https://github.com/sapieonic/magick-agency/commit/2e85fcc2f588248920971f2674c6ef1ea66190e9))
* **server,console,super-admin,contracts,db,observability,web-ui:** VoiceLink on tenants' own carrier accounts, with carrier account modes (CR1–CR15) ([#130](https://github.com/sapieonic/magick-agency/issues/130)) ([eebb67a](https://github.com/sapieonic/magick-agency/commit/eebb67ac8af7cb1418239fafce9cc3c73e248d9e))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.32.0
    * @magick-agency/domain bumped to 0.17.1
    * @magick-agency/web-ui bumped to 0.5.0

## [0.35.0](https://github.com/sapieonic/magick-agency/compare/console-v0.34.0...console-v0.35.0) (2026-11-24)


### Features

* **domain,server,db,console,contracts,observability:** abandonment grace per campaign (default 3 s), a Resume warning and answer-to-audio on the dashboard ([#124](https://github.com/sapieonic/magick-agency/issues/124)) ([9cf0280](https://github.com/sapieonic/magick-agency/commit/9cf02808fb1101b968791a2bb4129430be91a015))
* **server,console,mobile,contracts,domain:** More details under the agent station's customer card (AS20) ([#123](https://github.com/sapieonic/magick-agency/issues/123)) ([7fc1aa5](https://github.com/sapieonic/magick-agency/commit/7fc1aa58b09ab0475c02c733a9ce3e8e1dcf2714))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.31.0
    * @magick-agency/domain bumped to 0.17.0

## [0.34.0](https://github.com/sapieonic/magick-agency/compare/console-v0.33.0...console-v0.34.0) (2026-11-23)


### Features

* **console:** four-step campaign setup for New campaign, Settings and templates (CS1–CS21) ([#121](https://github.com/sapieonic/magick-agency/issues/121)) ([b4d1153](https://github.com/sapieonic/magick-agency/commit/b4d115355c0d5c0698641dcc43918498252fcca4))
* **server,console,mobile,contracts,db:** one call log for dialler, soft-phone and inbound calls, and "Every call must belong to a campaign" ([#120](https://github.com/sapieonic/magick-agency/issues/120)) ([9f4e07e](https://github.com/sapieonic/magick-agency/commit/9f4e07e60ff3468bf21a284c8369f1d6aa0e8f49))
* **server,console:** reusable campaign templates for organisations and accounts ([#118](https://github.com/sapieonic/magick-agency/issues/118)) ([4e94476](https://github.com/sapieonic/magick-agency/commit/4e94476d3b3845778d7283a477785d314c908c07))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.30.0
    * @magick-agency/domain bumped to 0.16.0

## [0.33.0](https://github.com/sapieonic/magick-agency/compare/console-v0.32.0...console-v0.33.0) (2026-11-22)


### Features

* **server,console:** end agent sessions forgotten offline after 2 hours (OS9) ([#116](https://github.com/sapieonic/magick-agency/issues/116)) ([8b2210e](https://github.com/sapieonic/magick-agency/commit/8b2210ecd7282118c0a4b6bfe1b5d2df8cc97700))


### Bug Fixes

* **console:** let New campaign set the call summary profile ([#115](https://github.com/sapieonic/magick-agency/issues/115)) ([c4e08d2](https://github.com/sapieonic/magick-agency/commit/c4e08d239fc919841f017f4776f9c218beea9471))

## [0.32.0](https://github.com/sapieonic/magick-agency/compare/console-v0.31.0...console-v0.32.0) (2026-11-21)


### Features

* **server,console,contracts,db:** archive draft and stopped campaigns, on their own screen ([#111](https://github.com/sapieonic/magick-agency/issues/111)) ([6f746d7](https://github.com/sapieonic/magick-agency/commit/6f746d75e177178f6ec75fac0e8bdd5e18579dc4))
* **server,console,contracts,domain,db,observability:** Compare agents, a metric-driven comparison of agents on Reports ([#113](https://github.com/sapieonic/magick-agency/issues/113)) ([f044649](https://github.com/sapieonic/magick-agency/commit/f044649d88410421bf526e855fd6943394137b76))
* **server,console,mobile,contracts,domain:** supervisors choose the customer card's facts, with per-campaign script keys (AS19) ([#114](https://github.com/sapieonic/magick-agency/issues/114)) ([5a55653](https://github.com/sapieonic/magick-agency/commit/5a556535f59d22f2cc60e67c61e93fec4340552f))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.29.0
    * @magick-agency/domain bumped to 0.15.0

## [0.31.0](https://github.com/sapieonic/magick-agency/compare/console-v0.30.0...console-v0.31.0) (2026-11-20)


### Features

* carry every package's version in logs, traces and metrics ([#108](https://github.com/sapieonic/magick-agency/issues/108)) ([5fd83eb](https://github.com/sapieonic/magick-agency/commit/5fd83eb938d40daa92fb1bfaa43bc9cc043c6b93))
* **server,console,mobile,contracts,db:** the agent station redesign, phases 0 to 2 ([#110](https://github.com/sapieonic/magick-agency/issues/110)) ([d3d50e2](https://github.com/sapieonic/magick-agency/commit/d3d50e295e377d42c4bb583dbce05e46dff89c92))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.28.0
    * @magick-agency/domain bumped to 0.14.0
    * @magick-agency/web-ui bumped to 0.4.0

## [0.30.0](https://github.com/sapieonic/magick-agency/compare/console-v0.29.0...console-v0.30.0) (2026-11-19)


### Features

* **console,server,contracts,db:** say when a call summary waits on the AI service, and transcribe cut-short recordings at most twice ([#104](https://github.com/sapieonic/magick-agency/issues/104)) ([7149546](https://github.com/sapieonic/magick-agency/commit/7149546e4dc846f8c89440248b5e9fa8e6ce7468))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.27.0
    * @magick-agency/domain bumped to 0.13.1

## [0.29.0](https://github.com/sapieonic/magick-agency/compare/console-v0.28.0...console-v0.29.0) (2026-11-19)


### Features

* **console:** Live floor's Needs you now and Campaigns scroll inside one shared pane ([#105](https://github.com/sapieonic/magick-agency/issues/105)) ([646152b](https://github.com/sapieonic/magick-agency/commit/646152bceb9168ab1c582115eac16ddeee55d74a))

## [0.28.0](https://github.com/sapieonic/magick-agency/compare/console-v0.27.0...console-v0.28.0) (2026-11-19)


### Features

* **console,server,mobile:** the Live floor's Phase 3 ([#102](https://github.com/sapieonic/magick-agency/issues/102)) ([8ef92ac](https://github.com/sapieonic/magick-agency/commit/8ef92acfc0262adaa4a6c2af0771ef327eea824c))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.26.0
    * @magick-agency/domain bumped to 0.13.0

## [0.27.0](https://github.com/sapieonic/magick-agency/compare/console-v0.26.1...console-v0.27.0) (2026-11-19)


### Features

* **console,server:** rebuild the supervisor's Home as the Live floor ([#100](https://github.com/sapieonic/magick-agency/issues/100)) ([e15a179](https://github.com/sapieonic/magick-agency/commit/e15a1791a16333cbbc95c836765a8f726824ae55))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.25.0
    * @magick-agency/domain bumped to 0.12.2

## [0.26.1](https://github.com/sapieonic/magick-agency/compare/console-v0.26.0...console-v0.26.1) (2026-11-18)


### Bug Fixes

* **console:** show which setting stops a campaign saving, and what its draft holds ([#97](https://github.com/sapieonic/magick-agency/issues/97)) ([8283ae1](https://github.com/sapieonic/magick-agency/commit/8283ae1ac563733fe3c5d79bd0ef3bdd28de5a2d))

## [0.26.0](https://github.com/sapieonic/magick-agency/compare/console-v0.25.1...console-v0.26.0) (2026-11-17)


### Features

* **server,console,mobile:** live call listening for supervisors ([#94](https://github.com/sapieonic/magick-agency/issues/94)) ([53dbadc](https://github.com/sapieonic/magick-agency/commit/53dbadcc931827421960f5dda7ae0968d747746c))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.24.0
    * @magick-agency/domain bumped to 0.12.1

## [0.25.1](https://github.com/sapieonic/magick-agency/compare/console-v0.25.0...console-v0.25.1) (2026-11-16)


### Bug Fixes

* **console,web-ui:** distinguish the two Connected counts on campaign insights ([#92](https://github.com/sapieonic/magick-agency/issues/92)) ([32ab7f1](https://github.com/sapieonic/magick-agency/commit/32ab7f175b64ad14a7d5a605548030e6a2133e80))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/web-ui bumped to 0.3.1

## [0.25.0](https://github.com/sapieonic/magick-agency/compare/console-v0.24.0...console-v0.25.0) (2026-11-16)


### Features

* **server,console,mobile,contracts,db,report-renderer:** honour recording off, promise to pay, Do Not Call scope, soft-phone results and a checked import ([#90](https://github.com/sapieonic/magick-agency/issues/90)) ([69c4ffc](https://github.com/sapieonic/magick-agency/commit/69c4ffc0816044abad051eba6f44199c2965a325))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.23.0
    * @magick-agency/domain bumped to 0.12.0

## [0.24.0](https://github.com/sapieonic/magick-agency/compare/console-v0.23.1...console-v0.24.0) (2026-11-15)


### Features

* **server,console,mobile:** show "Dialling a customer…" while a hidden dial rings ([#88](https://github.com/sapieonic/magick-agency/issues/88)) ([fc2527c](https://github.com/sapieonic/magick-agency/commit/fc2527c8ef15021d5ba7b44aff06f4c3a8b0b2fb))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.22.0
    * @magick-agency/domain bumped to 0.11.1

## [0.23.1](https://github.com/sapieonic/magick-agency/compare/console-v0.23.0...console-v0.23.1) (2026-11-14)


### Bug Fixes

* **console,super-admin:** smooth the revamped UIs at ultrawide, laptop and phone sizes ([#86](https://github.com/sapieonic/magick-agency/issues/86)) ([ef4b939](https://github.com/sapieonic/magick-agency/commit/ef4b93995e8145d3f2c0f4f9dc475bdd464ffffd))

## [0.23.0](https://github.com/sapieonic/magick-agency/compare/console-v0.22.0...console-v0.23.0) (2026-11-13)


### Features

* **server,mobile:** ring an away agent's phone for inbound calls (Mode B) ([#80](https://github.com/sapieonic/magick-agency/issues/80)) ([f3e2e53](https://github.com/sapieonic/magick-agency/commit/f3e2e53fd7ccbfb31c15de120f84fe01a4d06fdc))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.21.0
    * @magick-agency/domain bumped to 0.11.0

## [0.22.0](https://github.com/sapieonic/magick-agency/compare/console-v0.21.0...console-v0.22.0) (2026-11-12)


### Features

* **server,console,mobile,contracts,db:** one station per agent, on one device, across tenants ([#75](https://github.com/sapieonic/magick-agency/issues/75)) ([35a7608](https://github.com/sapieonic/magick-agency/commit/35a7608ff98bd938c2a2387daf51e711679d4bc7))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.20.0
    * @magick-agency/domain bumped to 0.10.1

## [0.21.0](https://github.com/sapieonic/magick-agency/compare/console-v0.20.0...console-v0.21.0) (2026-11-12)


### ⚠ BREAKING CHANGES

* **console,server,contracts,db,mobile:** AgencyHomeCampaign drops callbacks_overdue for allocation, staffing, today and settings.

### Features

* **console,server,contracts,db,mobile:** one console shell with Home, a Settings hub and one search ([#76](https://github.com/sapieonic/magick-agency/issues/76)) ([71960ed](https://github.com/sapieonic/magick-agency/commit/71960ed438e219fd63e922066af0b41b84cc8b79))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.19.0
    * @magick-agency/domain bumped to 0.10.0

## [0.20.0](https://github.com/sapieonic/magick-agency/compare/console-v0.19.0...console-v0.20.0) (2026-11-11)


### Features

* **server,console,contracts,db:** combine up to three columns into one roster duplicate key ([#69](https://github.com/sapieonic/magick-agency/issues/69)) ([bd606ad](https://github.com/sapieonic/magick-agency/commit/bd606ad0b911c395ce254f1b4e3f2bb3f87ab326))
* **server,mobile,contracts,console:** take inbound calls on the agent app's station ([#71](https://github.com/sapieonic/magick-agency/issues/71)) ([bff4694](https://github.com/sapieonic/magick-agency/commit/bff4694127b18ad53d41c873f3081c175196bf52))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.18.0
    * @magick-agency/domain bumped to 0.9.0

## [0.19.0](https://github.com/sapieonic/magick-agency/compare/console-v0.18.1...console-v0.19.0) (2026-11-10)


### Features

* **server,console,super-admin,contracts,db,domain,observability,mobile:** inbound calls on Plivo numbers, with sticky agents, a team queue and Missed calls ([#66](https://github.com/sapieonic/magick-agency/issues/66)) ([851a9a8](https://github.com/sapieonic/magick-agency/commit/851a9a88dade52ce09cc020ff0f048dd1ac1ab4c))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.17.0
    * @magick-agency/domain bumped to 0.8.0

## [0.18.1](https://github.com/sapieonic/magick-agency/compare/console-v0.18.0...console-v0.18.1) (2026-11-09)


### Bug Fixes

* **console:** keep the page still when the account switcher opens ([#64](https://github.com/sapieonic/magick-agency/issues/64)) ([c03e87b](https://github.com/sapieonic/magick-agency/commit/c03e87bf82c22e85acdfe50f34e716feed04f2d0))

## [0.18.0](https://github.com/sapieonic/magick-agency/compare/console-v0.17.0...console-v0.18.0) (2026-11-09)


### Features

* **server,console,report-renderer,contracts,db,web-ui,observability:** agent, campaign and account reports as PDF and Excel ([#60](https://github.com/sapieonic/magick-agency/issues/60)) ([9506c81](https://github.com/sapieonic/magick-agency/commit/9506c81f33fae5a8d0ce56fb885b63857fa462c3))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.16.0
    * @magick-agency/domain bumped to 0.7.1
    * @magick-agency/web-ui bumped to 0.3.0

## [0.17.0](https://github.com/sapieonic/magick-agency/compare/console-v0.16.0...console-v0.17.0) (2026-11-07)


### Features

* **server,console,contracts,db,domain:** automatic outcomes for unanswered calls ([#58](https://github.com/sapieonic/magick-agency/issues/58)) ([7879bfc](https://github.com/sapieonic/magick-agency/commit/7879bfcf1e9742f8613c5420163ec8c536fe1ae3))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.15.0
    * @magick-agency/domain bumped to 0.7.0

## [0.16.0](https://github.com/sapieonic/magick-agency/compare/console-v0.15.0...console-v0.16.0) (2026-11-07)


### Features

* **server,console,super-admin,contracts,db,mobile:** Plivo on tenants' own carrier accounts ([#56](https://github.com/sapieonic/magick-agency/issues/56)) ([1b3384a](https://github.com/sapieonic/magick-agency/commit/1b3384a05e9906efec2e9be5631f192115d4cd4e))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.14.0
    * @magick-agency/domain bumped to 0.6.0
    * @magick-agency/web-ui bumped to 0.2.0

## [0.15.0](https://github.com/sapieonic/magick-agency/compare/console-v0.14.0...console-v0.15.0) (2026-11-07)


### Features

* **console:** split campaign Insights into Overview, Calls, Agents, Callbacks and Health tabs ([#53](https://github.com/sapieonic/magick-agency/issues/53)) ([5f3b6a1](https://github.com/sapieonic/magick-agency/commit/5f3b6a1048371a711ce181dac6c8167921af5c59))

## [0.14.0](https://github.com/sapieonic/magick-agency/compare/console-v0.13.0...console-v0.14.0) (2026-11-07)


### Features

* **server,console,contracts,db:** dedicated caller ID per agent on a campaign ([#51](https://github.com/sapieonic/magick-agency/issues/51)) ([0d89c15](https://github.com/sapieonic/magick-agency/commit/0d89c15844269ce446cc77075c3423f0cf604c5c))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.13.0
    * @magick-agency/domain bumped to 0.5.1

## [0.13.0](https://github.com/sapieonic/magick-agency/compare/console-v0.12.0...console-v0.13.0) (2026-11-07)


### Features

* **server,console,mobile:** customer history, one number across the tenant's campaigns ([#50](https://github.com/sapieonic/magick-agency/issues/50)) ([d1c9f78](https://github.com/sapieonic/magick-agency/commit/d1c9f786476a8f287248126ff98c93a9458aab9e))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.12.0
    * @magick-agency/domain bumped to 0.5.0

## [0.12.0](https://github.com/sapieonic/magick-agency/compare/console-v0.11.0...console-v0.12.0) (2026-11-06)


### Features

* **console,server:** scope console URLs to their tenant and account ([#48](https://github.com/sapieonic/magick-agency/issues/48)) ([d29d2fa](https://github.com/sapieonic/magick-agency/commit/d29d2faf7d478425a7e0c392f1d0137a2417e935))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.11.0

## [0.11.0](https://github.com/sapieonic/magick-agency/compare/console-v0.10.0...console-v0.11.0) (2026-11-05)


### Features

* **server,console,super-admin,contracts:** create accounts from the console and super-admin ([#46](https://github.com/sapieonic/magick-agency/issues/46)) ([853e1c2](https://github.com/sapieonic/magick-agency/commit/853e1c21bf62e3019bb85c80f305a1fe5e0b3400))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.10.0

## [0.10.0](https://github.com/sapieonic/magick-agency/compare/console-v0.9.0...console-v0.10.0) (2026-11-05)


### ⚠ BREAKING CHANGES

* **server,console,db,contracts:** several running campaigns per account ([#44](https://github.com/sapieonic/magick-agency/issues/44))

### Features

* **server,console,db,contracts:** several running campaigns per account ([#44](https://github.com/sapieonic/magick-agency/issues/44)) ([da33207](https://github.com/sapieonic/magick-agency/commit/da33207080d817c58eb63d7cdf7c4d8a310ac7f9))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.9.0

## [0.9.0](https://github.com/sapieonic/magick-agency/compare/console-v0.8.0...console-v0.9.0) (2026-11-05)


### Features

* **console,contracts:** set the abandonment ceiling by dragging a line on the meter ([#42](https://github.com/sapieonic/magick-agency/issues/42)) ([1bd8002](https://github.com/sapieonic/magick-agency/commit/1bd80029b4c989c6c3afc43eafdbaf5f75f97bc1))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.8.0

## [0.8.0](https://github.com/sapieonic/magick-agency/compare/console-v0.7.0...console-v0.8.0) (2026-11-05)


### Features

* **server,console,mobile,db,contracts:** campaign insights page ([#39](https://github.com/sapieonic/magick-agency/issues/39)) ([2183301](https://github.com/sapieonic/magick-agency/commit/2183301fdb6d384839a3af359de0740bfcd742de))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.7.0

## [0.7.0](https://github.com/sapieonic/magick-agency/compare/console-v0.6.0...console-v0.7.0) (2026-11-04)


### Features

* **server:** serve the API on its own host ([#36](https://github.com/sapieonic/magick-agency/issues/36)) ([1beb73c](https://github.com/sapieonic/magick-agency/commit/1beb73c7e9cee6e3dbeefdf767f883493cf9b654))

## [0.6.0](https://github.com/sapieonic/magick-agency/compare/console-v0.5.0...console-v0.6.0) (2026-11-04)


### Features

* **server,console,mobile,contracts,db,domain:** contact assignment, My contacts and agent retry ([#33](https://github.com/sapieonic/magick-agency/issues/33)) ([38aea1b](https://github.com/sapieonic/magick-agency/commit/38aea1b1d660a56c2f9d25885511f391dbd4905c))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.6.0

## [0.5.0](https://github.com/sapieonic/magick-agency/compare/console-v0.4.0...console-v0.5.0) (2026-11-03)


### Features

* **server,console,mobile,contracts,db,domain:** redial the same customer from the wrap-up screen ([#31](https://github.com/sapieonic/magick-agency/issues/31)) ([a3cf3ae](https://github.com/sapieonic/magick-agency/commit/a3cf3aef0c5c34833be7f1c000dbec88570d758e))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.5.0

## [0.4.0](https://github.com/sapieonic/magick-agency/compare/console-v0.3.0...console-v0.4.0) (2026-11-03)


### Features

* **server,console:** carry 400–500 simultaneous calls on one host ([#29](https://github.com/sapieonic/magick-agency/issues/29)) ([16ebb23](https://github.com/sapieonic/magick-agency/commit/16ebb233721a8bd6aedb05f795005fdb95fd845c))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.4.0

## [0.3.0](https://github.com/sapieonic/magick-agency/compare/console-v0.2.0...console-v0.3.0) (2026-11-02)


### Features

* **server,console:** choose the column a roster upload checks for duplicates ([#27](https://github.com/sapieonic/magick-agency/issues/27)) ([1cf6327](https://github.com/sapieonic/magick-agency/commit/1cf6327200c3fd8be0c4328e17cde83ac54bab93))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.3.0

## [0.2.0](https://github.com/sapieonic/magick-agency/compare/console-v0.1.0...console-v0.2.0) (2026-11-01)


### ⚠ BREAKING CHANGES

* **server,console,super-admin:** an account_admin, tenant_admin or tenant_owner invitation can no longer be accepted from a sign-in on a different email address.

### Features

* **mobile,server:** agent mobile app V1 with the soft phone, and its server support ([#22](https://github.com/sapieonic/magick-agency/issues/22)) ([61fa54b](https://github.com/sapieonic/magick-agency/commit/61fa54ba8f172daca8a1cdce50a99f70c0b5ba7e))
* **server,console:** soft phone: ad hoc dialing, campaign-tagged outcomes and call fields, switch from a running campaign ([#21](https://github.com/sapieonic/magick-agency/issues/21)) ([335ffce](https://github.com/sapieonic/magick-agency/commit/335ffce169082af4cddebf7640d70c371262cd29))


### Bug Fixes

* **server,console,super-admin:** send invite emails to every invited role ([#20](https://github.com/sapieonic/magick-agency/issues/20)) ([c9fd548](https://github.com/sapieonic/magick-agency/commit/c9fd5481ab6eb09509dea2905953efd7409a5005))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.2.0
