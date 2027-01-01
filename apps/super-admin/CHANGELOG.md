# Changelog

## [0.15.2](https://github.com/sapieonic/magick-agency/compare/super-admin-v0.15.1...super-admin-v0.15.2) (2027-01-01)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.47.0

## [0.15.1](https://github.com/sapieonic/magick-agency/compare/super-admin-v0.15.0...super-admin-v0.15.1) (2026-12-26)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.46.0

## [0.15.0](https://github.com/sapieonic/magick-agency/compare/super-admin-v0.14.0...super-admin-v0.15.0) (2026-12-24)


### Features

* **console,super-admin,web-ui,server,db:** fix the erase timeout, show or hide passwords, light or dark on the agent's menu, and clearer call history ([#198](https://github.com/sapieonic/magick-agency/issues/198)) ([103a7c8](https://github.com/sapieonic/magick-agency/commit/103a7c8e63c1fa251a4cecabe1c785ba5701addb))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/web-ui bumped to 0.10.0

## [0.14.0](https://github.com/sapieonic/magick-agency/compare/super-admin-v0.13.1...super-admin-v0.14.0) (2026-12-22)


### Features

* **server,console,super-admin,contracts:** choose at erase time whether to block the number ([#195](https://github.com/sapieonic/magick-agency/issues/195)) ([a169af6](https://github.com/sapieonic/magick-agency/commit/a169af65abc9bb16ecee8ba422a39982d50cd2ed))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.45.0
    * @magick-agency/web-ui bumped to 0.9.0

## [0.13.1](https://github.com/sapieonic/magick-agency/compare/super-admin-v0.13.0...super-admin-v0.13.1) (2026-12-21)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.44.0

## [0.13.0](https://github.com/sapieonic/magick-agency/compare/super-admin-v0.12.0...super-admin-v0.13.0) (2026-12-20)


### ⚠ BREAKING CHANGES

* **server,console,super-admin,mobile,db,contracts,aws,docker:** a deployment that never set AGENCY_RETENTION_DAYS now deletes customer data older than 180 days on its first purge.

### Features

* **web-ui,console,super-admin,mobile,server:** Newsprint palettes, generated app colours and Call coming on Live floor (B29, LF42) ([#181](https://github.com/sapieonic/magick-agency/issues/181)) ([b921c15](https://github.com/sapieonic/magick-agency/commit/b921c159c8001c3bc85c8f91fbcbc2eb8acf49f0))


### Bug Fixes

* **server,console,super-admin,mobile,db,contracts,aws,docker:** close the 35 findings of the 2026-12-19 security audit ([#185](https://github.com/sapieonic/magick-agency/issues/185)) ([56bc8c3](https://github.com/sapieonic/magick-agency/commit/56bc8c3f3725701822932ff0bbdd92b4ab41171b))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.43.0
    * @magick-agency/web-ui bumped to 0.8.0

## [0.12.0](https://github.com/sapieonic/magick-agency/compare/super-admin-v0.11.2...super-admin-v0.12.0) (2026-12-18)


### Features

* **console,server:** choose which accounts use each phone number ([#175](https://github.com/sapieonic/magick-agency/issues/175)) ([0b1f71e](https://github.com/sapieonic/magick-agency/commit/0b1f71ec726c2c20295a390ce4004dfa34d7c54e))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.42.0

## [0.11.2](https://github.com/sapieonic/magick-agency/compare/super-admin-v0.11.1...super-admin-v0.11.2) (2026-12-17)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.41.0
    * @magick-agency/web-ui bumped to 0.7.0

## [0.11.1](https://github.com/sapieonic/magick-agency/compare/super-admin-v0.11.0...super-admin-v0.11.1) (2026-12-14)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.40.1

## [0.11.0](https://github.com/sapieonic/magick-agency/compare/super-admin-v0.10.3...super-admin-v0.11.0) (2026-12-13)


### Features

* **server,console,super-admin,mobile,contracts,db:** put an organisation's account on hold (tenant access phase 1) ([#162](https://github.com/sapieonic/magick-agency/issues/162)) ([bb20290](https://github.com/sapieonic/magick-agency/commit/bb202903043cf1a7d704a9c033a9caacb1a0a1e1))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.40.0

## [0.10.3](https://github.com/sapieonic/magick-agency/compare/super-admin-v0.10.2...super-admin-v0.10.3) (2026-12-12)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.39.0

## [0.10.2](https://github.com/sapieonic/magick-agency/compare/super-admin-v0.10.1...super-admin-v0.10.2) (2026-12-07)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.38.0

## [0.10.1](https://github.com/sapieonic/magick-agency/compare/super-admin-v0.10.0...super-admin-v0.10.1) (2026-12-06)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.37.0

## [0.10.0](https://github.com/sapieonic/magick-agency/compare/super-admin-v0.9.0...super-admin-v0.10.0) (2026-12-06)


### Features

* **domain,server,contracts,observability,super-admin:** predictive dialling phase 1: extension points, live estimates, brake, simulator and the go/no-go (PR1–PR14) ([#148](https://github.com/sapieonic/magick-agency/issues/148)) ([055c692](https://github.com/sapieonic/magick-agency/commit/055c6927648e02673ccd73977c1e90bed1860cbd))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.36.0

## [0.9.0](https://github.com/sapieonic/magick-agency/compare/super-admin-v0.8.2...super-admin-v0.9.0) (2026-12-05)


### Features

* **server,super-admin,console,contracts,db,observability:** Twilio as a third carrier, on the service's account and tenants' own, outbound and inbound (TW1–TW33) ([#144](https://github.com/sapieonic/magick-agency/issues/144)) ([9796cab](https://github.com/sapieonic/magick-agency/commit/9796cab33ab821f54b4d5337060cd5b8562daea1))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.35.0

## [0.8.2](https://github.com/sapieonic/magick-agency/compare/super-admin-v0.8.1...super-admin-v0.8.2) (2026-12-01)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.34.0
    * @magick-agency/web-ui bumped to 0.6.0

## [0.8.1](https://github.com/sapieonic/magick-agency/compare/super-admin-v0.8.0...super-admin-v0.8.1) (2026-11-28)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.33.0

## [0.8.0](https://github.com/sapieonic/magick-agency/compare/super-admin-v0.7.3...super-admin-v0.8.0) (2026-11-26)


### Features

* **server,console,super-admin,contracts,db,observability,web-ui:** VoiceLink on tenants' own carrier accounts, with carrier account modes (CR1–CR15) ([#130](https://github.com/sapieonic/magick-agency/issues/130)) ([eebb67a](https://github.com/sapieonic/magick-agency/commit/eebb67ac8af7cb1418239fafce9cc3c73e248d9e))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.32.0
    * @magick-agency/web-ui bumped to 0.5.0

## [0.7.3](https://github.com/sapieonic/magick-agency/compare/super-admin-v0.7.2...super-admin-v0.7.3) (2026-11-24)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.31.0

## [0.7.2](https://github.com/sapieonic/magick-agency/compare/super-admin-v0.7.1...super-admin-v0.7.2) (2026-11-23)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.30.0

## [0.7.1](https://github.com/sapieonic/magick-agency/compare/super-admin-v0.7.0...super-admin-v0.7.1) (2026-11-21)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.29.0

## [0.7.0](https://github.com/sapieonic/magick-agency/compare/super-admin-v0.6.3...super-admin-v0.7.0) (2026-11-20)


### Features

* carry every package's version in logs, traces and metrics ([#108](https://github.com/sapieonic/magick-agency/issues/108)) ([5fd83eb](https://github.com/sapieonic/magick-agency/commit/5fd83eb938d40daa92fb1bfaa43bc9cc043c6b93))
* **server,console,mobile,contracts,db:** the agent station redesign, phases 0 to 2 ([#110](https://github.com/sapieonic/magick-agency/issues/110)) ([d3d50e2](https://github.com/sapieonic/magick-agency/commit/d3d50e295e377d42c4bb583dbce05e46dff89c92))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.28.0
    * @magick-agency/web-ui bumped to 0.4.0

## [0.6.3](https://github.com/sapieonic/magick-agency/compare/super-admin-v0.6.2...super-admin-v0.6.3) (2026-11-19)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.27.0

## [0.6.2](https://github.com/sapieonic/magick-agency/compare/super-admin-v0.6.1...super-admin-v0.6.2) (2026-11-19)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.26.0

## [0.6.1](https://github.com/sapieonic/magick-agency/compare/super-admin-v0.6.0...super-admin-v0.6.1) (2026-11-19)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.25.0

## [0.6.0](https://github.com/sapieonic/magick-agency/compare/super-admin-v0.5.8...super-admin-v0.6.0) (2026-11-17)


### Features

* **server,console,mobile:** live call listening for supervisors ([#94](https://github.com/sapieonic/magick-agency/issues/94)) ([53dbadc](https://github.com/sapieonic/magick-agency/commit/53dbadcc931827421960f5dda7ae0968d747746c))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.24.0

## [0.5.8](https://github.com/sapieonic/magick-agency/compare/super-admin-v0.5.7...super-admin-v0.5.8) (2026-11-16)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/web-ui bumped to 0.3.1

## [0.5.7](https://github.com/sapieonic/magick-agency/compare/super-admin-v0.5.6...super-admin-v0.5.7) (2026-11-16)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.23.0

## [0.5.6](https://github.com/sapieonic/magick-agency/compare/super-admin-v0.5.5...super-admin-v0.5.6) (2026-11-15)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.22.0

## [0.5.5](https://github.com/sapieonic/magick-agency/compare/super-admin-v0.5.4...super-admin-v0.5.5) (2026-11-14)


### Bug Fixes

* **console,super-admin:** smooth the revamped UIs at ultrawide, laptop and phone sizes ([#86](https://github.com/sapieonic/magick-agency/issues/86)) ([ef4b939](https://github.com/sapieonic/magick-agency/commit/ef4b93995e8145d3f2c0f4f9dc475bdd464ffffd))

## [0.5.4](https://github.com/sapieonic/magick-agency/compare/super-admin-v0.5.3...super-admin-v0.5.4) (2026-11-13)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.21.0

## [0.5.3](https://github.com/sapieonic/magick-agency/compare/super-admin-v0.5.2...super-admin-v0.5.3) (2026-11-12)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.20.0

## [0.5.2](https://github.com/sapieonic/magick-agency/compare/super-admin-v0.5.1...super-admin-v0.5.2) (2026-11-12)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.19.0

## [0.5.1](https://github.com/sapieonic/magick-agency/compare/super-admin-v0.5.0...super-admin-v0.5.1) (2026-11-11)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.18.0

## [0.5.0](https://github.com/sapieonic/magick-agency/compare/super-admin-v0.4.2...super-admin-v0.5.0) (2026-11-10)


### Features

* **server,console,super-admin,contracts,db,domain,observability,mobile:** inbound calls on Plivo numbers, with sticky agents, a team queue and Missed calls ([#66](https://github.com/sapieonic/magick-agency/issues/66)) ([851a9a8](https://github.com/sapieonic/magick-agency/commit/851a9a88dade52ce09cc020ff0f048dd1ac1ab4c))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.17.0

## [0.4.2](https://github.com/sapieonic/magick-agency/compare/super-admin-v0.4.1...super-admin-v0.4.2) (2026-11-09)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.16.0
    * @magick-agency/web-ui bumped to 0.3.0

## [0.4.1](https://github.com/sapieonic/magick-agency/compare/super-admin-v0.4.0...super-admin-v0.4.1) (2026-11-07)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.15.0

## [0.4.0](https://github.com/sapieonic/magick-agency/compare/super-admin-v0.3.3...super-admin-v0.4.0) (2026-11-07)


### Features

* **server,console,super-admin,contracts,db,mobile:** Plivo on tenants' own carrier accounts ([#56](https://github.com/sapieonic/magick-agency/issues/56)) ([1b3384a](https://github.com/sapieonic/magick-agency/commit/1b3384a05e9906efec2e9be5631f192115d4cd4e))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.14.0
    * @magick-agency/web-ui bumped to 0.2.0

## [0.3.3](https://github.com/sapieonic/magick-agency/compare/super-admin-v0.3.2...super-admin-v0.3.3) (2026-11-07)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.13.0

## [0.3.2](https://github.com/sapieonic/magick-agency/compare/super-admin-v0.3.1...super-admin-v0.3.2) (2026-11-07)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.12.0

## [0.3.1](https://github.com/sapieonic/magick-agency/compare/super-admin-v0.3.0...super-admin-v0.3.1) (2026-11-06)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.11.0

## [0.3.0](https://github.com/sapieonic/magick-agency/compare/super-admin-v0.2.7...super-admin-v0.3.0) (2026-11-05)


### Features

* **server,console,super-admin,contracts:** create accounts from the console and super-admin ([#46](https://github.com/sapieonic/magick-agency/issues/46)) ([853e1c2](https://github.com/sapieonic/magick-agency/commit/853e1c21bf62e3019bb85c80f305a1fe5e0b3400))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.10.0

## [0.2.7](https://github.com/sapieonic/magick-agency/compare/super-admin-v0.2.6...super-admin-v0.2.7) (2026-11-05)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.9.0

## [0.2.6](https://github.com/sapieonic/magick-agency/compare/super-admin-v0.2.5...super-admin-v0.2.6) (2026-11-05)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.8.0

## [0.2.5](https://github.com/sapieonic/magick-agency/compare/super-admin-v0.2.4...super-admin-v0.2.5) (2026-11-05)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.7.0

## [0.2.4](https://github.com/sapieonic/magick-agency/compare/super-admin-v0.2.3...super-admin-v0.2.4) (2026-11-04)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.6.0

## [0.2.3](https://github.com/sapieonic/magick-agency/compare/super-admin-v0.2.2...super-admin-v0.2.3) (2026-11-03)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.5.0

## [0.2.2](https://github.com/sapieonic/magick-agency/compare/super-admin-v0.2.1...super-admin-v0.2.2) (2026-11-03)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.4.0

## [0.2.1](https://github.com/sapieonic/magick-agency/compare/super-admin-v0.2.0...super-admin-v0.2.1) (2026-11-02)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.3.0

## [0.2.0](https://github.com/sapieonic/magick-agency/compare/super-admin-v0.1.0...super-admin-v0.2.0) (2026-11-01)


### ⚠ BREAKING CHANGES

* **server,console,super-admin:** an account_admin, tenant_admin or tenant_owner invitation can no longer be accepted from a sign-in on a different email address.

### Bug Fixes

* **server,console,super-admin:** send invite emails to every invited role ([#20](https://github.com/sapieonic/magick-agency/issues/20)) ([c9fd548](https://github.com/sapieonic/magick-agency/commit/c9fd5481ab6eb09509dea2905953efd7409a5005))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @magick-agency/contracts bumped to 0.2.0
