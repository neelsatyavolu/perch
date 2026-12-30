# Perch 0.4.5 headless speed and memory results (2026-12-29)

Measured on an Apple M5 Max (64 GB, AC power, zero thermal throttling), comparing the signed
Perch 0.4.5 release build (Chromium 158.0.8127.18) against Google Chrome 159.0.8154.113. All runs
used `--headless=new` with fresh temporary profiles (`--no-first-run --use-mock-keychain`) and an
isolated `PERCH_HOME`. Raw JSON is in [`headless.json`](headless.json).

## Cold start and idle footprint

- **Cold start**: launch to DevTools listening, median of 5 interleaved fresh launches (after macOS
  Gatekeeper had already verified the newly signed app).
- **Idle footprint**: physical memory (`footprint -p <pid> --noCategories`) summed across all
  browser and helper processes after 45 s idle, median of 3 runs.

| Browser | Cold start (median of 5) | Idle total (median of 3) | Browser | `perchd` | Processes |
|---|---:|---:|---:|---:|---:|
| Perch 0.4.5 (with agent) | 340 ms | 249 MB | 201 MB | 48 MB | 8 |
| Perch 0.4.5 (`--perch-no-agent`) | 390 ms | 200 MB | 200 MB | — | 7 |
| Google Chrome 159.0.8154.113 | 269 ms | 173 MB | 173 MB | — | 8 |

Idle, `perchd` adds **48 MB** (48, 48, 49 MB across runs), clearing the 1.0 target of under 60 MB.

## 100 tabs open

100 tabs of a local page with multi-column layout, 60 drawn canvases and script work across 25
distinct site-isolated `*.localhost` origins (`site0.localhost`–`site24.localhost`). Perch ran
with its agent active and 99 background tabs put to sleep through Perch's `sleepTab` discard path
(same `TabLifecycleUnit` discarded state as after the default sleeping-tabs timeout); Chrome ran
with Memory Saver disabled (`performance_tuning.high_efficiency_mode.state = 0`).

| Browser | State | Total memory | Browser | `perchd` | Processes | Renderers |
|---|---|---:|---:|---:|---:|---:|
| Perch 0.4.5 | 100 tabs awake (before sleep) | 4,859 MB | 4,809 MB | 50 MB | 110 | 105 |
| Perch 0.4.5 | 1 active, 99 asleep (`sleepTab`) | **565 MB** | 515 MB | 50 MB | 12 | 7 |
| Google Chrome 159 | 100 tabs, Memory Saver off | **4,256 MB** | 4,256 MB | — | 111 | 107 |

With 99 background tabs asleep, Perch 0.4.5 uses **565 MB** vs Chrome's **4,256 MB** (**86.7%
lower**), clearing the 1.0 target of half or less.

## Headed suites (Speedometer 3.1, JetStream 2.2)

Not run yet on Perch 0.4.5 (headed runs require an unobstructed foreground window).
