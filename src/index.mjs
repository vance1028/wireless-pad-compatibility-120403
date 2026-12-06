// 台架库统一出口（供测试与外部脚本复用；CLI/服务见 cli.mjs / server.mjs）。
export * from './domain.mjs'
export { DeviceSimulator, sampleCleanCurve, mulberry32 } from './simulator.mjs'
export { replayDocument, timelineFromDocument, benchFromDocument } from './replay.mjs'
export { Lab } from './lab.mjs'
export { createJsonLineParser, createTcpIngestServer, sendJsonLines, frameJsonLine } from './transport.mjs'
export { createHttpApp, startHttpServer } from './server.mjs'
export { runGuidedScenario, runOverlapReplay, runLiveLifecycle, loadFixture, DEFAULT_FIXTURE } from './scenario.mjs'
export { renderTraveler, renderReview, renderChecks, renderDecisionLine } from './render.mjs'
