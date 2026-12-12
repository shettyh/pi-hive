# Changelog

## [0.7.0](https://github.com/shettyh/pi-troop/compare/v0.6.0...v0.7.0) (2026-12-12)


### Features

* **engine:** smart auto-apply, safe undo, reliable steering, and completion summary ([d4dbe2d](https://github.com/shettyh/pi-troop/commit/d4dbe2db6f3164117511f092f9b5e56400eb6d55))
* **extension:** add live Pi orchestrator UX, scrollback milestones, and controller-level auto-apply ([390c2b5](https://github.com/shettyh/pi-troop/commit/390c2b56d2c769c11bdf499ed198a10624787f7d))
* Pi-native always-alive orchestrator, durable scrollback comms, smart auto-apply & safe undo ([9f38adb](https://github.com/shettyh/pi-troop/commit/9f38adbfda9d6dc9b4e589d07d5a3dcd6883ea94))


### Bug Fixes

* **engine:** guard concurrent delegation steerTask race and detached-HEAD undo on named branch ([dfb4f90](https://github.com/shettyh/pi-troop/commit/dfb4f90f3aa8730b13667f54f3afa9490c79b5ad))
* **extension:** address reviewer P0/P1/P2 findings for live orchestrator UX ([f356794](https://github.com/shettyh/pi-troop/commit/f356794dcf655c12df73684e78b5430863e5d7ac))

## [0.6.0](https://github.com/shettyh/pi-troop/compare/v0.5.2...v0.6.0) (2026-12-12)


### Features

* default tool budgets, maxTotalSpawns, and subagentTimeoutMs to unlimited with unified clearable cap overrides ([a0e4bac](https://github.com/shettyh/pi-troop/commit/a0e4bacbfb07a1b53405b4762bca26d046873cb1))
* make maxTotalSpawns unlimited by default and unify clearable cap overrides ([9780eaa](https://github.com/shettyh/pi-troop/commit/9780eaa939719c298eb1c6f296adf0c58def7458))
* make scoutToolBudget and verifierToolBudget configurable with unlimited default ([991a2e0](https://github.com/shettyh/pi-troop/commit/991a2e06ac0d4dfb66110dad16acc00424882261))
* make subagent timeout unlimited by default and configurable via subagentTimeoutMs ([9ce1073](https://github.com/shettyh/pi-troop/commit/9ce1073958df12ca03d9748874a921019265b445))

## [0.5.2](https://github.com/shettyh/pi-troop/compare/v0.5.1...v0.5.2) (2026-12-12)


### Bug Fixes

* resolve polyglot dependency-isolation traps and upgrade live observability UX ([fccee11](https://github.com/shettyh/pi-troop/commit/fccee119f33d2f713504bcf629485d4f2167e17d))
* resolve polyglot dependency-isolation traps and upgrade live observability UX ([f9ee230](https://github.com/shettyh/pi-troop/commit/f9ee230535e023ff5085f87671227f98cbb752cb))

## [0.5.1](https://github.com/shettyh/pi-troop/compare/v0.5.0...v0.5.1) (2026-12-12)


### Bug Fixes

* resolve adversarial review regressions and pre-existing edge-case bugs ([b1fbbbe](https://github.com/shettyh/pi-troop/commit/b1fbbbeb5abd0cd0269389e177e95988397fee85))

## [0.5.0](https://github.com/shettyh/pi-troop/compare/v0.4.0...v0.5.0) (2026-12-12)


### Features

* improve contract review UX, add /troop review & approve, and skip unignored scout cache paths ([4f3f09e](https://github.com/shettyh/pi-troop/commit/4f3f09eaeaf534bed388a3d159e660966bfbbb58))

## [0.4.0](https://github.com/shettyh/pi-troop/compare/v0.3.0...v0.4.0) (2026-12-11)


### Features

* add one-command /troop "&lt;goal&gt;" default with auto-apply and streamline docs ([97b778c](https://github.com/shettyh/pi-troop/commit/97b778cb04cd9a7c2238cb2fdb1cdf37bc6f6de2))

## [0.3.0](https://github.com/shettyh/pi-troop/compare/v0.2.0...v0.3.0) (2026-12-11)


### Features

* **bench:** add Phase 2 dogfood scenarios for proposals, amendments, and rpc_detached ([1f03e4d](https://github.com/shettyh/pi-troop/commit/1f03e4d41c4dece029bb1ce05c88166e78a7ffc2))
* **config:** add /troop configure, persistent global/project config, and per-run role model flags ([f66c4d8](https://github.com/shettyh/pi-troop/commit/f66c4d84837018077cd3c2e521f69920239a0fc2))


### Bug Fixes

* **ci:** eliminate stall watchdog timer races in macOS CI tests ([28df58c](https://github.com/shettyh/pi-troop/commit/28df58c54ebdb25aff9a15c372ddb14fe7782fd3))
* **rpc:** fix process-terminal grace race and stale asyncSnapshot status precedence ([826cc8f](https://github.com/shettyh/pi-troop/commit/826cc8fb6c2ddd7211f26d2e4a99b49748afaa7f))
* **rpc:** poll reattached detached workers and retry session_start RPC reconciliation ([d1daa6f](https://github.com/shettyh/pi-troop/commit/d1daa6fb034d682ad5ff2505416ebde5f4b844cc))

## [0.2.0](https://github.com/shettyh/pi-troop/compare/v0.1.0...v0.2.0) (2026-12-11)


### Features

* **phase2:** amendment scout prompts, unified diff util, and proposal prompt wiring ([374f0da](https://github.com/shettyh/pi-troop/commit/374f0daebaca4d571770d829f3e9c6a9de7ddca2))
* **phase2:** CLI parsers and formatters for proposals, amend, and steer ([be4d134](https://github.com/shettyh/pi-troop/commit/be4d1341071d7673ae48061cbab31a908a1fa443))
* **phase2:** controller proposals, contract amendments, and rpc_detached lifecycle ([382e62a](https://github.com/shettyh/pi-troop/commit/382e62af9d24d989a0c4d89183a592b2bf9b3952))
* **phase2:** foundation types, config, DAG holds, and proposal store ([86641b7](https://github.com/shettyh/pi-troop/commit/86641b75113efc6f20e4ab6a62a91eb63cf01fb6))
* **phase2:** Pi extension commands for proposals, amend, steer, and docs ([995a134](https://github.com/shettyh/pi-troop/commit/995a1346ddff4b934f8d2c29a50e7bdf5066cc2b))
* **phase2:** pi-subagents rpc_detached worker runner ([0c3b17b](https://github.com/shettyh/pi-troop/commit/0c3b17b8165ad152d9ad0ab0f9c471337e3aef30))
* **phase2:** UDS IPC bridge and troop_propose_task worker tool ([dc5e39e](https://github.com/shettyh/pi-troop/commit/dc5e39e9d9cfae3cf718d9dab29088de0266c2e8))


### Bug Fixes

* **phase2:** address Stage 4 verification findings on reload adoption, pause, steer, and lifecycle ([401e852](https://github.com/shettyh/pi-troop/commit/401e8524e1e0901fa837081572f76073ff5881ec))

## [0.1.0](https://github.com/shettyh/pi-troop/compare/v0.0.1...v0.1.0) (2026-12-11)


### Features

* **bench:** add synthetic dogfood benchmark harness, scenarios, tests, and docs ([12e50be](https://github.com/shettyh/pi-troop/commit/12e50be7b773390d453f911996e3d881d6ff7a14))
* implement pi-hive Phase 1 MVP ([a9b2aa6](https://github.com/shettyh/pi-troop/commit/a9b2aa65a224287598c19e9a2b4f7804eabbf0bc))


### Bug Fixes

* persist retry/escalation state, enforce stall watchdog, add CI typecheck ([c26e806](https://github.com/shettyh/pi-troop/commit/c26e8069b3493042f63b1cacc00b9a177e2ea538))
* **worktree:** pass fallback git identity to squash merge and avoid misclassifying fatal merge errors ([3cffa3c](https://github.com/shettyh/pi-troop/commit/3cffa3cddd17400ae82b17c1a4c2bf3a6be38fdd))
