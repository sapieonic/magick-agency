# Changelog

## [0.26.1](https://github.com/sapieonic/magick-agency/compare/domain-v0.26.0...domain-v0.26.1) (2027-01-01)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.47.0

## [0.26.0](https://github.com/sapieonic/magick-agency/compare/domain-v0.25.3...domain-v0.26.0) (2026-12-26)


### Features

* **server,console,domain,db,contracts:** run a MagickVoice automation after each campaign call ([#200](https://github.com/sapieonic/magick-agency/issues/200)) ([f3c941f](https://github.com/sapieonic/magick-agency/commit/f3c941fc0a47b7a5b7dd061bdb7aa4f87df164a3))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.46.0

## [0.25.3](https://github.com/sapieonic/magick-agency/compare/domain-v0.25.2...domain-v0.25.3) (2026-12-22)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.45.0

## [0.25.2](https://github.com/sapieonic/magick-agency/compare/domain-v0.25.1...domain-v0.25.2) (2026-12-21)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.44.0

## [0.25.1](https://github.com/sapieonic/magick-agency/compare/domain-v0.25.0...domain-v0.25.1) (2026-12-20)


### Dependencies

* **server,docker,ci:** Node 24 LTS and Redis 8 for the images, CI and dev stack ([#188](https://github.com/sapieonic/magick-agency/issues/188)) ([0e801c6](https://github.com/sapieonic/magick-agency/commit/0e801c685be0d43f182de26de678637463f319f7))

## [0.25.0](https://github.com/sapieonic/magick-agency/compare/domain-v0.24.0...domain-v0.25.0) (2026-12-20)


### ⚠ BREAKING CHANGES

* **server,console,super-admin,mobile,db,contracts,aws,docker:** a deployment that never set AGENCY_RETENTION_DAYS now deletes customer data older than 180 days on its first purge.

### Bug Fixes

* **server,console,super-admin,mobile,db,contracts,aws,docker:** close the 35 findings of the 2026-12-19 security audit ([#185](https://github.com/sapieonic/magick-agency/issues/185)) ([56bc8c3](https://github.com/sapieonic/magick-agency/commit/56bc8c3f3725701822932ff0bbdd92b4ab41171b))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.43.0

## [0.24.0](https://github.com/sapieonic/magick-agency/compare/domain-v0.23.0...domain-v0.24.0) (2026-12-18)


### Features

* **console,server:** choose per campaign what agents can see ([#176](https://github.com/sapieonic/magick-agency/issues/176)) ([c1e6e0b](https://github.com/sapieonic/magick-agency/commit/c1e6e0ba569c7dc5672ef21572c262e0e03a28b2))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.42.0

## [0.23.0](https://github.com/sapieonic/magick-agency/compare/domain-v0.22.2...domain-v0.23.0) (2026-12-17)


### ⚠ BREAKING CHANGES

* **server,contracts,db:** agency_calls.status, the attempt outcome, the release reason and the manual call's outcome and end reason have a new value, `unreachable`. A client that switches on them must handle it (the console and the mobile app here do).

### Features

* **console,mobile,server:** a call-coming tone, and a campaign setting to turn call tones off ([#173](https://github.com/sapieonic/magick-agency/issues/173)) ([513a3a3](https://github.com/sapieonic/magick-agency/commit/513a3a3db39a1e4984d87a336930dd639842b7c6))
* **server,contracts,db:** a switched-off phone gets its own outcome, and every call keeps the carrier's cause ([#171](https://github.com/sapieonic/magick-agency/issues/171)) ([6219d70](https://github.com/sapieonic/magick-agency/commit/6219d704ca4751c75c7e1e3e624217a7adf8e711))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.41.0

## [0.22.2](https://github.com/sapieonic/magick-agency/compare/domain-v0.22.1...domain-v0.22.2) (2026-12-14)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.40.1

## [0.22.1](https://github.com/sapieonic/magick-agency/compare/domain-v0.22.0...domain-v0.22.1) (2026-12-13)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.40.0

## [0.22.0](https://github.com/sapieonic/magick-agency/compare/domain-v0.21.0...domain-v0.22.0) (2026-12-12)


### Features

* **server,console,contracts,mobile,db,e2e:** predictive dialling phase 3: choose the mode in the console, monitor it, the station and app, answering-machine detection ([#156](https://github.com/sapieonic/magick-agency/issues/156)) ([9269107](https://github.com/sapieonic/magick-agency/commit/9269107b1cf1151582420cdfb460752edbb4a7d2))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.39.0

## [0.21.0](https://github.com/sapieonic/magick-agency/compare/domain-v0.20.1...domain-v0.21.0) (2026-12-07)


### Features

* **server,console,contracts,domain,db,observability:** predictive dialling phase 2: ring first, pick the agent at the answer, the brake live, behind agency_predictive_enabled ([#152](https://github.com/sapieonic/magick-agency/issues/152)) ([8838158](https://github.com/sapieonic/magick-agency/commit/8838158628646f3b242fe204591fb1f480f92706))


### Bug Fixes

* unstick wrap-ups, keep hidden consoles connected, judge recordings by file length ([#153](https://github.com/sapieonic/magick-agency/issues/153)) ([a37547a](https://github.com/sapieonic/magick-agency/commit/a37547a2273d33ca2b9020024d74187b0289f1b3))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.38.0

## [0.20.1](https://github.com/sapieonic/magick-agency/compare/domain-v0.20.0...domain-v0.20.1) (2026-12-06)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.37.0

## [0.20.0](https://github.com/sapieonic/magick-agency/compare/domain-v0.19.1...domain-v0.20.0) (2026-12-06)


### Features

* **domain,server,contracts,observability,super-admin:** predictive dialling phase 1: extension points, live estimates, brake, simulator and the go/no-go (PR1–PR14) ([#148](https://github.com/sapieonic/magick-agency/issues/148)) ([055c692](https://github.com/sapieonic/magick-agency/commit/055c6927648e02673ccd73977c1e90bed1860cbd))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.36.0

## [0.19.1](https://github.com/sapieonic/magick-agency/compare/domain-v0.19.0...domain-v0.19.1) (2026-12-05)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.35.0

## [0.19.0](https://github.com/sapieonic/magick-agency/compare/domain-v0.18.0...domain-v0.19.0) (2026-12-01)


### Features

* **server,console,contracts,db,e2e:** MagickVoice phase 3: automations live, signed events, events sweep ([#142](https://github.com/sapieonic/magick-agency/issues/142)) ([bcf4ffb](https://github.com/sapieonic/magick-agency/commit/bcf4ffbf4e00b8ebd785af8193f0df3be05bf1ac))
* **server,console,contracts,db:** link an account to MagickVoice, with the automation rules, run log and worker ([#139](https://github.com/sapieonic/magick-agency/issues/139)) ([29fb3b2](https://github.com/sapieonic/magick-agency/commit/29fb3b2807efe560b1b967f7936b0cd7e00917aa))
* **server:** WhatsApp after an outcome, through MagickVoice ([#141](https://github.com/sapieonic/magick-agency/issues/141)) ([295e18d](https://github.com/sapieonic/magick-agency/commit/295e18d6fbcd3215bb9bbbe1276c44a4ab12968d))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.34.0

## [0.18.0](https://github.com/sapieonic/magick-agency/compare/domain-v0.17.1...domain-v0.18.0) (2026-11-28)


### Features

* **server,console,contracts,domain,observability:** Team performance on Reports, how the whole team did on one campaign or all (TP1–TP20) ([#138](https://github.com/sapieonic/magick-agency/issues/138)) ([0f40623](https://github.com/sapieonic/magick-agency/commit/0f40623bbe22c148633410f57c00e006ccfb5a48))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.33.0

## [0.17.1](https://github.com/sapieonic/magick-agency/compare/domain-v0.17.0...domain-v0.17.1) (2026-11-26)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.32.0

## [0.17.0](https://github.com/sapieonic/magick-agency/compare/domain-v0.16.0...domain-v0.17.0) (2026-11-24)


### Features

* **domain,server,db,console,contracts,observability:** abandonment grace per campaign (default 3 s), a Resume warning and answer-to-audio on the dashboard ([#124](https://github.com/sapieonic/magick-agency/issues/124)) ([9cf0280](https://github.com/sapieonic/magick-agency/commit/9cf02808fb1101b968791a2bb4129430be91a015))
* **server,console,mobile,contracts,domain:** More details under the agent station's customer card (AS20) ([#123](https://github.com/sapieonic/magick-agency/issues/123)) ([7fc1aa5](https://github.com/sapieonic/magick-agency/commit/7fc1aa58b09ab0475c02c733a9ce3e8e1dcf2714))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.31.0

## [0.16.0](https://github.com/sapieonic/magick-agency/compare/domain-v0.15.0...domain-v0.16.0) (2026-11-23)


### Features

* **server,console:** reusable campaign templates for organisations and accounts ([#118](https://github.com/sapieonic/magick-agency/issues/118)) ([4e94476](https://github.com/sapieonic/magick-agency/commit/4e94476d3b3845778d7283a477785d314c908c07))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.30.0

## [0.15.0](https://github.com/sapieonic/magick-agency/compare/domain-v0.14.0...domain-v0.15.0) (2026-11-21)


### Features

* **server,console,contracts,domain,db,observability:** Compare agents, a metric-driven comparison of agents on Reports ([#113](https://github.com/sapieonic/magick-agency/issues/113)) ([f044649](https://github.com/sapieonic/magick-agency/commit/f044649d88410421bf526e855fd6943394137b76))
* **server,console,mobile,contracts,domain:** supervisors choose the customer card's facts, with per-campaign script keys (AS19) ([#114](https://github.com/sapieonic/magick-agency/issues/114)) ([5a55653](https://github.com/sapieonic/magick-agency/commit/5a556535f59d22f2cc60e67c61e93fec4340552f))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.29.0

## [0.14.0](https://github.com/sapieonic/magick-agency/compare/domain-v0.13.1...domain-v0.14.0) (2026-11-20)


### Features

* **server,console,mobile,contracts,db:** the agent station redesign, phases 0 to 2 ([#110](https://github.com/sapieonic/magick-agency/issues/110)) ([d3d50e2](https://github.com/sapieonic/magick-agency/commit/d3d50e295e377d42c4bb583dbce05e46dff89c92))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.28.0

## [0.13.1](https://github.com/sapieonic/magick-agency/compare/domain-v0.13.0...domain-v0.13.1) (2026-11-19)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.27.0

## [0.13.0](https://github.com/sapieonic/magick-agency/compare/domain-v0.12.2...domain-v0.13.0) (2026-11-19)


### Features

* **console,server,mobile:** the Live floor's Phase 3 ([#102](https://github.com/sapieonic/magick-agency/issues/102)) ([8ef92ac](https://github.com/sapieonic/magick-agency/commit/8ef92acfc0262adaa4a6c2af0771ef327eea824c))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.26.0

## [0.12.2](https://github.com/sapieonic/magick-agency/compare/domain-v0.12.1...domain-v0.12.2) (2026-11-19)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.25.0

## [0.12.1](https://github.com/sapieonic/magick-agency/compare/domain-v0.12.0...domain-v0.12.1) (2026-11-17)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.24.0

## [0.12.0](https://github.com/sapieonic/magick-agency/compare/domain-v0.11.1...domain-v0.12.0) (2026-11-16)


### Features

* **server,console,mobile,contracts,db,report-renderer:** honour recording off, promise to pay, Do Not Call scope, soft-phone results and a checked import ([#90](https://github.com/sapieonic/magick-agency/issues/90)) ([69c4ffc](https://github.com/sapieonic/magick-agency/commit/69c4ffc0816044abad051eba6f44199c2965a325))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.23.0

## [0.11.1](https://github.com/sapieonic/magick-agency/compare/domain-v0.11.0...domain-v0.11.1) (2026-11-15)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.22.0

## [0.11.0](https://github.com/sapieonic/magick-agency/compare/domain-v0.10.1...domain-v0.11.0) (2026-11-13)


### Features

* **server,mobile:** ring an away agent's phone for inbound calls (Mode B) ([#80](https://github.com/sapieonic/magick-agency/issues/80)) ([f3e2e53](https://github.com/sapieonic/magick-agency/commit/f3e2e53fd7ccbfb31c15de120f84fe01a4d06fdc))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.21.0

## [0.10.1](https://github.com/sapieonic/magick-agency/compare/domain-v0.10.0...domain-v0.10.1) (2026-11-12)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.20.0

## [0.10.0](https://github.com/sapieonic/magick-agency/compare/domain-v0.9.0...domain-v0.10.0) (2026-11-12)


### ⚠ BREAKING CHANGES

* **console,server,contracts,db,mobile:** AgencyHomeCampaign drops callbacks_overdue for allocation, staffing, today and settings.

### Features

* **console,server,contracts,db,mobile:** one console shell with Home, a Settings hub and one search ([#76](https://github.com/sapieonic/magick-agency/issues/76)) ([71960ed](https://github.com/sapieonic/magick-agency/commit/71960ed438e219fd63e922066af0b41b84cc8b79))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.19.0

## [0.9.0](https://github.com/sapieonic/magick-agency/compare/domain-v0.8.0...domain-v0.9.0) (2026-11-11)


### Features

* **server,mobile,contracts,console:** take inbound calls on the agent app's station ([#71](https://github.com/sapieonic/magick-agency/issues/71)) ([bff4694](https://github.com/sapieonic/magick-agency/commit/bff4694127b18ad53d41c873f3081c175196bf52))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.18.0

## [0.8.0](https://github.com/sapieonic/magick-agency/compare/domain-v0.7.1...domain-v0.8.0) (2026-11-10)


### Features

* **server,console,super-admin,contracts,db,domain,observability,mobile:** inbound calls on Plivo numbers, with sticky agents, a team queue and Missed calls ([#66](https://github.com/sapieonic/magick-agency/issues/66)) ([851a9a8](https://github.com/sapieonic/magick-agency/commit/851a9a88dade52ce09cc020ff0f048dd1ac1ab4c))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.17.0

## [0.7.1](https://github.com/sapieonic/magick-agency/compare/domain-v0.7.0...domain-v0.7.1) (2026-11-09)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.16.0

## [0.7.0](https://github.com/sapieonic/magick-agency/compare/domain-v0.6.0...domain-v0.7.0) (2026-11-07)


### Features

* **server,console,contracts,db,domain:** automatic outcomes for unanswered calls ([#58](https://github.com/sapieonic/magick-agency/issues/58)) ([7879bfc](https://github.com/sapieonic/magick-agency/commit/7879bfcf1e9742f8613c5420163ec8c536fe1ae3))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.15.0

## [0.6.0](https://github.com/sapieonic/magick-agency/compare/domain-v0.5.1...domain-v0.6.0) (2026-11-07)


### Features

* **server,console,super-admin,contracts,db,mobile:** Plivo on tenants' own carrier accounts ([#56](https://github.com/sapieonic/magick-agency/issues/56)) ([1b3384a](https://github.com/sapieonic/magick-agency/commit/1b3384a05e9906efec2e9be5631f192115d4cd4e))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.14.0

## [0.5.1](https://github.com/sapieonic/magick-agency/compare/domain-v0.5.0...domain-v0.5.1) (2026-11-07)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.13.0

## [0.5.0](https://github.com/sapieonic/magick-agency/compare/domain-v0.4.5...domain-v0.5.0) (2026-11-07)


### Features

* **server,console,mobile:** customer history, one number across the tenant's campaigns ([#50](https://github.com/sapieonic/magick-agency/issues/50)) ([d1c9f78](https://github.com/sapieonic/magick-agency/commit/d1c9f786476a8f287248126ff98c93a9458aab9e))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.12.0

## [0.4.5](https://github.com/sapieonic/magick-agency/compare/domain-v0.4.4...domain-v0.4.5) (2026-11-06)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.11.0

## [0.4.4](https://github.com/sapieonic/magick-agency/compare/domain-v0.4.3...domain-v0.4.4) (2026-11-05)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.10.0

## [0.4.3](https://github.com/sapieonic/magick-agency/compare/domain-v0.4.2...domain-v0.4.3) (2026-11-05)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.9.0

## [0.4.2](https://github.com/sapieonic/magick-agency/compare/domain-v0.4.1...domain-v0.4.2) (2026-11-05)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.8.0

## [0.4.1](https://github.com/sapieonic/magick-agency/compare/domain-v0.4.0...domain-v0.4.1) (2026-11-05)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.7.0

## [0.4.0](https://github.com/sapieonic/magick-agency/compare/domain-v0.3.0...domain-v0.4.0) (2026-11-04)


### Features

* **server,console,mobile,contracts,db,domain:** contact assignment, My contacts and agent retry ([#33](https://github.com/sapieonic/magick-agency/issues/33)) ([38aea1b](https://github.com/sapieonic/magick-agency/commit/38aea1b1d660a56c2f9d25885511f391dbd4905c))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.6.0

## [0.3.0](https://github.com/sapieonic/magick-agency/compare/domain-v0.2.2...domain-v0.3.0) (2026-11-03)


### Features

* **server,console,mobile,contracts,db,domain:** redial the same customer from the wrap-up screen ([#31](https://github.com/sapieonic/magick-agency/issues/31)) ([a3cf3ae](https://github.com/sapieonic/magick-agency/commit/a3cf3aef0c5c34833be7f1c000dbec88570d758e))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.5.0

## [0.2.2](https://github.com/sapieonic/magick-agency/compare/domain-v0.2.1...domain-v0.2.2) (2026-11-03)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.4.0

## [0.2.1](https://github.com/sapieonic/magick-agency/compare/domain-v0.2.0...domain-v0.2.1) (2026-11-02)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.3.0

## [0.2.0](https://github.com/sapieonic/magick-agency/compare/domain-v0.1.0...domain-v0.2.0) (2026-11-01)


### Features

* **mobile,server:** agent mobile app V1 with the soft phone, and its server support ([#22](https://github.com/sapieonic/magick-agency/issues/22)) ([61fa54b](https://github.com/sapieonic/magick-agency/commit/61fa54ba8f172daca8a1cdce50a99f70c0b5ba7e))
* **server,console:** soft phone: ad hoc dialing, campaign-tagged outcomes and call fields, switch from a running campaign ([#21](https://github.com/sapieonic/magick-agency/issues/21)) ([335ffce](https://github.com/sapieonic/magick-agency/commit/335ffce169082af4cddebf7640d70c371262cd29))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.2.0
