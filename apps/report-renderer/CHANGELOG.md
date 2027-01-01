# Changelog

## [0.9.5](https://github.com/sapieonic/magick-agency/compare/report-renderer-v0.9.4...report-renderer-v0.9.5) (2027-01-01)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.47.0

## [0.9.4](https://github.com/sapieonic/magick-agency/compare/report-renderer-v0.9.3...report-renderer-v0.9.4) (2026-12-26)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.46.0

## [0.9.3](https://github.com/sapieonic/magick-agency/compare/report-renderer-v0.9.2...report-renderer-v0.9.3) (2026-12-22)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.45.0

## [0.9.2](https://github.com/sapieonic/magick-agency/compare/report-renderer-v0.9.1...report-renderer-v0.9.2) (2026-12-21)


### Dependencies

* **docker,ci,report-renderer:** Postgres 19 for the dev stack, CI and e2e ([#191](https://github.com/sapieonic/magick-agency/issues/191)) ([b25cacb](https://github.com/sapieonic/magick-agency/commit/b25cacba3d9478e4e6dab659a2b0566cd1c503f8))
* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.44.0

## [0.9.1](https://github.com/sapieonic/magick-agency/compare/report-renderer-v0.9.0...report-renderer-v0.9.1) (2026-12-20)


### Dependencies

* **server,docker,ci:** Node 24 LTS and Redis 8 for the images, CI and dev stack ([#188](https://github.com/sapieonic/magick-agency/issues/188)) ([0e801c6](https://github.com/sapieonic/magick-agency/commit/0e801c685be0d43f182de26de678637463f319f7))

## [0.9.0](https://github.com/sapieonic/magick-agency/compare/report-renderer-v0.8.1...report-renderer-v0.9.0) (2026-12-20)


### ⚠ BREAKING CHANGES

* **server,console,super-admin,mobile,db,contracts,aws,docker:** a deployment that never set AGENCY_RETENTION_DAYS now deletes customer data older than 180 days on its first purge.

### Bug Fixes

* **server,console,super-admin,mobile,db,contracts,aws,docker:** close the 35 findings of the 2026-12-19 security audit ([#185](https://github.com/sapieonic/magick-agency/issues/185)) ([56bc8c3](https://github.com/sapieonic/magick-agency/commit/56bc8c3f3725701822932ff0bbdd92b4ab41171b))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.43.0

## [0.8.1](https://github.com/sapieonic/magick-agency/compare/report-renderer-v0.8.0...report-renderer-v0.8.1) (2026-12-18)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.42.0

## [0.8.0](https://github.com/sapieonic/magick-agency/compare/report-renderer-v0.7.2...report-renderer-v0.8.0) (2026-12-17)


### ⚠ BREAKING CHANGES

* **server,contracts,db:** agency_calls.status, the attempt outcome, the release reason and the manual call's outcome and end reason have a new value, `unreachable`. A client that switches on them must handle it (the console and the mobile app here do).

### Features

* **server,contracts,db:** a switched-off phone gets its own outcome, and every call keeps the carrier's cause ([#171](https://github.com/sapieonic/magick-agency/issues/171)) ([6219d70](https://github.com/sapieonic/magick-agency/commit/6219d704ca4751c75c7e1e3e624217a7adf8e711))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.41.0

## [0.7.2](https://github.com/sapieonic/magick-agency/compare/report-renderer-v0.7.1...report-renderer-v0.7.2) (2026-12-14)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.40.1

## [0.7.1](https://github.com/sapieonic/magick-agency/compare/report-renderer-v0.7.0...report-renderer-v0.7.1) (2026-12-13)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.40.0

## [0.7.0](https://github.com/sapieonic/magick-agency/compare/report-renderer-v0.6.8...report-renderer-v0.7.0) (2026-12-12)


### Features

* **server,console,contracts,mobile,db,e2e:** predictive dialling phase 3: choose the mode in the console, monitor it, the station and app, answering-machine detection ([#156](https://github.com/sapieonic/magick-agency/issues/156)) ([9269107](https://github.com/sapieonic/magick-agency/commit/9269107b1cf1151582420cdfb460752edbb4a7d2))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.39.0

## [0.6.8](https://github.com/sapieonic/magick-agency/compare/report-renderer-v0.6.7...report-renderer-v0.6.8) (2026-12-07)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.38.0

## [0.6.7](https://github.com/sapieonic/magick-agency/compare/report-renderer-v0.6.6...report-renderer-v0.6.7) (2026-12-06)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.37.0

## [0.6.6](https://github.com/sapieonic/magick-agency/compare/report-renderer-v0.6.5...report-renderer-v0.6.6) (2026-12-06)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.36.0

## [0.6.5](https://github.com/sapieonic/magick-agency/compare/report-renderer-v0.6.4...report-renderer-v0.6.5) (2026-12-05)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.35.0

## [0.6.4](https://github.com/sapieonic/magick-agency/compare/report-renderer-v0.6.3...report-renderer-v0.6.4) (2026-12-01)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.34.0

## [0.6.3](https://github.com/sapieonic/magick-agency/compare/report-renderer-v0.6.2...report-renderer-v0.6.3) (2026-11-28)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.33.0

## [0.6.2](https://github.com/sapieonic/magick-agency/compare/report-renderer-v0.6.1...report-renderer-v0.6.2) (2026-11-26)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.32.0

## [0.6.1](https://github.com/sapieonic/magick-agency/compare/report-renderer-v0.6.0...report-renderer-v0.6.1) (2026-11-24)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.31.0

## [0.6.0](https://github.com/sapieonic/magick-agency/compare/report-renderer-v0.5.1...report-renderer-v0.6.0) (2026-11-23)


### Features

* **server,console,mobile,contracts,db:** one call log for dialler, soft-phone and inbound calls, and "Every call must belong to a campaign" ([#120](https://github.com/sapieonic/magick-agency/issues/120)) ([9f4e07e](https://github.com/sapieonic/magick-agency/commit/9f4e07e60ff3468bf21a284c8369f1d6aa0e8f49))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.30.0

## [0.5.1](https://github.com/sapieonic/magick-agency/compare/report-renderer-v0.5.0...report-renderer-v0.5.1) (2026-11-21)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.29.0

## [0.5.0](https://github.com/sapieonic/magick-agency/compare/report-renderer-v0.4.4...report-renderer-v0.5.0) (2026-11-20)


### Features

* carry every package's version in logs, traces and metrics ([#108](https://github.com/sapieonic/magick-agency/issues/108)) ([5fd83eb](https://github.com/sapieonic/magick-agency/commit/5fd83eb938d40daa92fb1bfaa43bc9cc043c6b93))
* **server,console,mobile,contracts,db:** the agent station redesign, phases 0 to 2 ([#110](https://github.com/sapieonic/magick-agency/issues/110)) ([d3d50e2](https://github.com/sapieonic/magick-agency/commit/d3d50e295e377d42c4bb583dbce05e46dff89c92))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.28.0

## [0.4.4](https://github.com/sapieonic/magick-agency/compare/report-renderer-v0.4.3...report-renderer-v0.4.4) (2026-11-19)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.27.0

## [0.4.3](https://github.com/sapieonic/magick-agency/compare/report-renderer-v0.4.2...report-renderer-v0.4.3) (2026-11-19)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.26.0

## [0.4.2](https://github.com/sapieonic/magick-agency/compare/report-renderer-v0.4.1...report-renderer-v0.4.2) (2026-11-19)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.25.0

## [0.4.1](https://github.com/sapieonic/magick-agency/compare/report-renderer-v0.4.0...report-renderer-v0.4.1) (2026-11-17)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.24.0

## [0.4.0](https://github.com/sapieonic/magick-agency/compare/report-renderer-v0.3.6...report-renderer-v0.4.0) (2026-11-16)


### Features

* **server,console,mobile,contracts,db,report-renderer:** honour recording off, promise to pay, Do Not Call scope, soft-phone results and a checked import ([#90](https://github.com/sapieonic/magick-agency/issues/90)) ([69c4ffc](https://github.com/sapieonic/magick-agency/commit/69c4ffc0816044abad051eba6f44199c2965a325))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.23.0

## [0.3.6](https://github.com/sapieonic/magick-agency/compare/report-renderer-v0.3.5...report-renderer-v0.3.6) (2026-11-15)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.22.0

## [0.3.5](https://github.com/sapieonic/magick-agency/compare/report-renderer-v0.3.4...report-renderer-v0.3.5) (2026-11-13)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.21.0

## [0.3.4](https://github.com/sapieonic/magick-agency/compare/report-renderer-v0.3.3...report-renderer-v0.3.4) (2026-11-12)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.20.0

## [0.3.3](https://github.com/sapieonic/magick-agency/compare/report-renderer-v0.3.2...report-renderer-v0.3.3) (2026-11-12)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.19.0

## [0.3.2](https://github.com/sapieonic/magick-agency/compare/report-renderer-v0.3.1...report-renderer-v0.3.2) (2026-11-11)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.18.0

## [0.3.1](https://github.com/sapieonic/magick-agency/compare/report-renderer-v0.3.0...report-renderer-v0.3.1) (2026-11-10)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.17.0

## [0.3.0](https://github.com/sapieonic/magick-agency/compare/report-renderer-v0.2.0...report-renderer-v0.3.0) (2026-11-09)


### Features

* **server,report-renderer:** Terraform builds the report renderer, publishes its Chromium layer and keeps the callback secret in SSM ([#62](https://github.com/sapieonic/magick-agency/issues/62)) ([9790275](https://github.com/sapieonic/magick-agency/commit/9790275a273c8b7f5536c7801810dbb0918dcb50))

## [0.2.0](https://github.com/sapieonic/magick-agency/compare/report-renderer-v0.1.0...report-renderer-v0.2.0) (2026-11-09)


### Features

* **server,console,report-renderer,contracts,db,web-ui,observability:** agent, campaign and account reports as PDF and Excel ([#60](https://github.com/sapieonic/magick-agency/issues/60)) ([9506c81](https://github.com/sapieonic/magick-agency/commit/9506c81f33fae5a8d0ce56fb885b63857fa462c3))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.16.0
