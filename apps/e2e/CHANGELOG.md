# Changelog

## [0.8.0](https://github.com/sapieonic/magick-agency/compare/e2e-v0.7.1...e2e-v0.8.0) (2027-01-01)


### Features

* **server,console,db,contracts:** refuse a campaign name already used in the account ([#209](https://github.com/sapieonic/magick-agency/issues/209)) ([bab9371](https://github.com/sapieonic/magick-agency/commit/bab937126c09dc18b0a60399e708eeeea28d9bed))


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @magick-agency/server bumped to 0.52.0

## [0.7.1](https://github.com/sapieonic/magick-agency/compare/e2e-v0.7.0...e2e-v0.7.1) (2026-12-26)


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @magick-agency/server bumped to 0.51.1

## [0.7.0](https://github.com/sapieonic/magick-agency/compare/e2e-v0.6.4...e2e-v0.7.0) (2026-12-26)


### Features

* **server,console,domain,db,contracts:** run a MagickVoice automation after each campaign call ([#200](https://github.com/sapieonic/magick-agency/issues/200)) ([f3c941f](https://github.com/sapieonic/magick-agency/commit/f3c941fc0a47b7a5b7dd061bdb7aa4f87df164a3))


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @magick-agency/server bumped to 0.51.0

## [0.6.4](https://github.com/sapieonic/magick-agency/compare/e2e-v0.6.3...e2e-v0.6.4) (2026-12-24)


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @magick-agency/server bumped to 0.50.0

## [0.6.3](https://github.com/sapieonic/magick-agency/compare/e2e-v0.6.2...e2e-v0.6.3) (2026-12-22)


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @magick-agency/server bumped to 0.49.0

## [0.6.2](https://github.com/sapieonic/magick-agency/compare/e2e-v0.6.1...e2e-v0.6.2) (2026-12-21)


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @magick-agency/server bumped to 0.48.2

## [0.6.1](https://github.com/sapieonic/magick-agency/compare/e2e-v0.6.0...e2e-v0.6.1) (2026-12-20)


### Dependencies

* **server,docker,ci:** Node 24 LTS and Redis 8 for the images, CI and dev stack ([#188](https://github.com/sapieonic/magick-agency/issues/188)) ([0e801c6](https://github.com/sapieonic/magick-agency/commit/0e801c685be0d43f182de26de678637463f319f7))
* The following workspace dependencies were updated
  * devDependencies
    * @magick-agency/server bumped to 0.48.1

## [0.6.0](https://github.com/sapieonic/magick-agency/compare/e2e-v0.5.2...e2e-v0.6.0) (2026-12-20)


### ⚠ BREAKING CHANGES

* **server,console,super-admin,mobile,db,contracts,aws,docker:** a deployment that never set AGENCY_RETENTION_DAYS now deletes customer data older than 180 days on its first purge.

### Bug Fixes

* **server,console,super-admin,mobile,db,contracts,aws,docker:** close the 35 findings of the 2026-12-19 security audit ([#185](https://github.com/sapieonic/magick-agency/issues/185)) ([56bc8c3](https://github.com/sapieonic/magick-agency/commit/56bc8c3f3725701822932ff0bbdd92b4ab41171b))


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @magick-agency/server bumped to 0.48.0

## [0.5.2](https://github.com/sapieonic/magick-agency/compare/e2e-v0.5.1...e2e-v0.5.2) (2026-12-19)


### Bug Fixes

* **e2e:** install the audio decoders in the E2E workflow, and refuse a run without them ([#179](https://github.com/sapieonic/magick-agency/issues/179)) ([378117f](https://github.com/sapieonic/magick-agency/commit/378117f8bc4b1c4ee149fe6772fee44d6d6382bc))

## [0.5.1](https://github.com/sapieonic/magick-agency/compare/e2e-v0.5.0...e2e-v0.5.1) (2026-12-18)


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @magick-agency/server bumped to 0.47.0

## [0.5.0](https://github.com/sapieonic/magick-agency/compare/e2e-v0.4.2...e2e-v0.5.0) (2026-12-17)


### ⚠ BREAKING CHANGES

* **server,contracts,db:** agency_calls.status, the attempt outcome, the release reason and the manual call's outcome and end reason have a new value, `unreachable`. A client that switches on them must handle it (the console and the mobile app here do).

### Features

* **console,mobile,server:** a call-coming tone, and a campaign setting to turn call tones off ([#173](https://github.com/sapieonic/magick-agency/issues/173)) ([513a3a3](https://github.com/sapieonic/magick-agency/commit/513a3a3db39a1e4984d87a336930dd639842b7c6))
* **server,contracts,db:** a switched-off phone gets its own outcome, and every call keeps the carrier's cause ([#171](https://github.com/sapieonic/magick-agency/issues/171)) ([6219d70](https://github.com/sapieonic/magick-agency/commit/6219d704ca4751c75c7e1e3e624217a7adf8e711))


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @magick-agency/server bumped to 0.46.0

## [0.4.2](https://github.com/sapieonic/magick-agency/compare/e2e-v0.4.1...e2e-v0.4.2) (2026-12-14)


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @magick-agency/server bumped to 0.45.1

## [0.4.1](https://github.com/sapieonic/magick-agency/compare/e2e-v0.4.0...e2e-v0.4.1) (2026-12-13)


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @magick-agency/server bumped to 0.45.0

## [0.4.0](https://github.com/sapieonic/magick-agency/compare/e2e-v0.3.4...e2e-v0.4.0) (2026-12-12)


### Features

* **server,console,contracts,mobile,db,e2e:** predictive dialling phase 3: choose the mode in the console, monitor it, the station and app, answering-machine detection ([#156](https://github.com/sapieonic/magick-agency/issues/156)) ([9269107](https://github.com/sapieonic/magick-agency/commit/9269107b1cf1151582420cdfb460752edbb4a7d2))


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @magick-agency/server bumped to 0.44.0

## [0.3.4](https://github.com/sapieonic/magick-agency/compare/e2e-v0.3.3...e2e-v0.3.4) (2026-12-07)


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @magick-agency/server bumped to 0.43.0

## [0.3.3](https://github.com/sapieonic/magick-agency/compare/e2e-v0.3.2...e2e-v0.3.3) (2026-12-06)


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @magick-agency/server bumped to 0.42.0

## [0.3.2](https://github.com/sapieonic/magick-agency/compare/e2e-v0.3.1...e2e-v0.3.2) (2026-12-06)


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @magick-agency/server bumped to 0.41.0

## [0.3.1](https://github.com/sapieonic/magick-agency/compare/e2e-v0.3.0...e2e-v0.3.1) (2026-12-05)


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @magick-agency/server bumped to 0.40.0

## [0.3.0](https://github.com/sapieonic/magick-agency/compare/e2e-v0.2.1...e2e-v0.3.0) (2026-12-01)


### Features

* **server,console,contracts,db,e2e:** MagickVoice phase 3: automations live, signed events, events sweep ([#142](https://github.com/sapieonic/magick-agency/issues/142)) ([bcf4ffb](https://github.com/sapieonic/magick-agency/commit/bcf4ffbf4e00b8ebd785af8193f0df3be05bf1ac))
* **server,console,contracts,db:** link an account to MagickVoice, with the automation rules, run log and worker ([#139](https://github.com/sapieonic/magick-agency/issues/139)) ([29fb3b2](https://github.com/sapieonic/magick-agency/commit/29fb3b2807efe560b1b967f7936b0cd7e00917aa))
* **server:** WhatsApp after an outcome, through MagickVoice ([#141](https://github.com/sapieonic/magick-agency/issues/141)) ([295e18d](https://github.com/sapieonic/magick-agency/commit/295e18d6fbcd3215bb9bbbe1276c44a4ab12968d))


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @magick-agency/server bumped to 0.39.0

## [0.2.1](https://github.com/sapieonic/magick-agency/compare/e2e-v0.2.0...e2e-v0.2.1) (2026-11-28)


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @magick-agency/server bumped to 0.38.0

## [0.2.0](https://github.com/sapieonic/magick-agency/compare/e2e-v0.1.0...e2e-v0.2.0) (2026-11-27)


### Features

* **e2e:** golden end-to-end suite with a simulated carrier and vendors ([#129](https://github.com/sapieonic/magick-agency/issues/129)) ([269d20e](https://github.com/sapieonic/magick-agency/commit/269d20e36fa43688597aa8306cb543010a8c750f))
