# Signal in the Dark — communication & watchdog simulation

> A prototype of the on-device application that runs on every node of the
> **Signal in the Dark** emergency mesh network. It simulates two solar-powered
> nodes that, during a total blackout, can reach each other **only by sending
> short radio messages** — and shows how a local **LLM "watchdog"** turns the
> incoming message stream into a live situational picture for a human operator.

This is the software half of the project described in [`Submission.md`](./Submission.md):
the radio hardware is real, but here we simulate the *app* that operators would
actually use on top of it, so you can see the idea working end-to-end on a laptop.

---

## What the simulation is meant to show

During a prolonged blackout, mobile networks and the power grid are down. A
decentralized, solar-powered mesh of devices — installed at hospitals, police
stations, schools and operations centres — keeps critical sites connected using
long-range radio (LoRa) over the Reticulum stack. Two things matter:

1. **Communication still works.** Each node is an independent device. It cannot
   see any shared database or cloud — it can only *send and receive messages*
   over the air. This simulation enforces that constraint in the code itself.

2. **Operators don't drown in messages.** During a real emergency, hundreds of
   short status reports, resource requests and missing-person notices fly across
   the network. Each node runs a **locally hosted LLM watchdog** that reads
   everything it receives and continuously re-summarises it into:
   *the situation now · facility capacity · open requests · available resources ·
   missing persons · incidents · suggested priorities.*

So every node has **two views of the same traffic**:

| View | What the operator sees |
|------|------------------------|
| 💬 **Messaging** | The raw "walkie-talkie": messages sent and received, in order. |
| 👁️ **Watchdog** | The LLM-aggregated situational picture built from *incoming* messages. |

The third screen — the **Mesh Visualizer** — is the part you watch: a dark
"blackout" map of the two nodes with their solar/battery gauges, expanding radio
rings, and every packet animating across the simulated LoRa link in real time.

---

## Quick start

Requires **Node.js ≥ 18** (uses the built-in `fetch`). No other setup needed —
it runs fully offline out of the box.

```bash
npm install
npm start
```

Then open, ideally in three separate windows:

| URL | Screen |
|-----|--------|
| <http://localhost:4000/>    | **Hub / control room** — links + the "Play blackout scenario" button |
| <http://localhost:4000/a>   | **Node A** — Motol Hospital console (messaging + watchdog) |
| <http://localhost:4000/b>   | **Node B** — Central EOC console (messaging + watchdog) |
| <http://localhost:4000/viz> | **Mesh Visualizer** — the airwaves |

**To see it all at once:** open the visualizer and both node consoles, then press
**▶ Play blackout scenario** on the hub (or the visualizer). A scripted exchange
plays out — incident → capacity report → resource matching → missing child — and
you'll watch packets cross the link while both watchdogs light up and fill in.

You can also just type messages yourself in either node console and send them.

> One-liner to start with the scenario pre-loaded:
> ```bash
> npm run demo
> ```

---

## How the LLM watchdog is powered

The watchdog has a **fallback chain** so the demo always works, and so it stays
true to the product's promise of running **without internet**:

```
groq  ──▶  gemini  ──▶  ollama  ──▶  heuristic (pure code, always available)
```

It tries each backend in order and uses the first that responds. With **no
configuration at all**, it lands on the built-in **heuristic aggregator** — a
small rule-based summariser (no model, no network) that groups messages by type,
sorts requests by urgency keywords, and derives suggested priorities. That's what
you see by default, and it's genuinely useful.

To use a real LLM, copy `.env.example` to `.env` and fill in **one** of:

| Backend | How to enable | Notes |
|---------|---------------|-------|
| **Groq** (free tier, fast) | `GROQ_API_KEY=...` — get one at <https://console.groq.com/keys> | OpenAI-compatible; default model `llama-3.1-8b-instant`. |
| **Google Gemini** (free tier) | `GEMINI_API_KEY=...` — <https://aistudio.google.com/apikey> | Default model `gemini-1.5-flash`. |
| **Ollama** (local, fully offline) | install <https://ollama.com>, then `ollama pull llama3.2` | **This is the closest match to the real product** — the model runs on the device itself. |
| **Heuristic** | nothing | Always works, even with no network and no model. |

Force a specific backend with `LLM_BACKEND=groq|gemini|ollama|mock` (where `mock`
= the heuristic). The active chain is shown on the hub page, in the visualizer
legend, and in the server console at startup.

The badge in each node's Watchdog tab tells you which backend actually produced
the current summary (e.g. `groq`, or an amber `heuristic` badge for the fallback).

---

## How it works (architecture)

One Node.js process runs everything, but the two nodes are **isolated modules
that never touch each other's state** — they communicate *only* through the
simulated radio link. That mirrors how two physically separate devices would
behave, and means the link could be swapped for a real LoRa/Reticulum transport
without changing a line of node logic.

```
                          ┌─────────────────────── server.js ───────────────────────┐
                          │  HTTP (3 web views)  +  WebSocket live push             │
                          └──────────┬───────────────────────────────┬──────────────┘
                                     │                                │
   Browser: /a  ◀── WebSocket ──▶  Node A  ──┐               ┌──  Node B  ◀── WebSocket ──▶  Browser: /b
   (messaging + watchdog)         (isolated)  │               │ (isolated)        (messaging + watchdog)
                                              ▼               ▼
                                       ┌─────────────────────────┐
                                       │       MeshLink          │   ← simulated LoRa radio
                                       │  latency · link quality │     (the ONLY path between nodes)
                                       └───────────┬─────────────┘
                                                   │ taps every transmission
                                                   ▼
   Browser: /viz  ◀───────────── WebSocket ──── visualizer    (animates each packet)

                 each Node's watchdog ─▶ llm.js ─▶ groq / gemini / ollama / heuristic
```

**Message flow:** an operator hits *Send* → the browser POSTs to
`/api/<node>/send` → the `Node` builds a small packet and hands it to
`MeshLink.transmit()` → the link waits a LoRa-like delay, then delivers it to the
**other** node's `receive()` and emits a `tx` tap that the visualizer animates →
the receiving node appends it to its inbox and, after a short debounce, re-runs
its watchdog → the new summary is pushed to that node's browser over WebSocket.

### Project structure

```
.
├── src/
│   ├── server.js     # orchestrator: HTTP + WebSocket, serves views, REST API, scenario
│   ├── node.js       # Node: isolated device — inbox/outbox + watchdog; sends only via the link
│   ├── link.js       # MeshLink: simulated radio channel (latency, link quality, taps)
│   ├── llm.js        # watchdog aggregator + backend fallback chain (groq/gemini/ollama/heuristic)
│   └── messages.js   # message "kinds", quick-send templates, scripted scenario
├── public/
│   ├── index.html        # hub / control room
│   ├── node.html + node.js   # per-node console (messaging + watchdog tabs)
│   ├── visualizer.html + visualizer.js   # Canvas animation of the airwaves
│   ├── md.js             # tiny offline markdown renderer for watchdog output
│   └── styles.css        # shared "blackout" theme
├── .env.example      # all configuration (everything optional)
└── package.json
```

### Message types

Messages are deliberately tiny — LoRa frames are small, so the real product would
use short structured messages exactly like these:

| Kind | Meaning |
|------|---------|
| 🛏️ Capacity update | bed / staffing / facility status |
| 🆘 Resource request | something a site needs |
| 🤝 Resource offer | something a site can provide |
| 🧒 Missing person | a missing-person notice |
| ⚠️ Incident report | an event/location report |
| 🔋 Status / infra | power, fuel, equipment status |
| 💬 Free text | anything else |

---

## Configuration reference

All optional — see [`.env.example`](./.env.example). Key settings:

| Variable | Default | Purpose |
|----------|---------|---------|
| `PORT` | `4000` | HTTP/WebSocket port |
| `LLM_BACKEND` | `auto` | `auto`, `groq`, `gemini`, `ollama`, or `mock` |
| `GROQ_API_KEY` / `GROQ_MODEL` | – / `llama-3.1-8b-instant` | Groq cloud |
| `GEMINI_API_KEY` / `GEMINI_MODEL` | – / `gemini-1.5-flash` | Google Gemini |
| `OLLAMA_URL` / `OLLAMA_MODEL` | `http://localhost:11434` / `llama3.2` | local Ollama |
| `LINK_LATENCY_MS` | `700,1500` | simulated one-way radio delay `min,max` (ms) |
| `SEED_SCENARIO` | `0` | `1` = auto-play the scripted scenario on startup |

---

## What's real vs. simulated

| Real / faithful | Simulated for the demo |
|-----------------|------------------------|
| Nodes communicate **only by message passing** — no shared state | The radio is an in-process channel, not actual LoRa hardware |
| Each node runs **its own** watchdog over **its own** inbox | Two nodes in one process instead of two physical devices |
| Local-LLM option (Ollama) works with **no internet** | Solar/battery gauges are cosmetic (illustrative, not modelled) |
| Pluggable transport — `MeshLink` could be replaced by Reticulum | Link quality/latency are randomised within a configured range |

### Mapping to the real product

- **`MeshLink` → Reticulum / LoRa transport.** Replace one module; node logic is
  untouched because nodes already treat the link as their only window outward.
- **`llm.js` heuristic/Ollama path → on-device local LLM.** The fallback chain is
  exactly the resilience story: prefer a capable model, but degrade gracefully to
  something that always runs offline.
- **Two nodes → N nodes.** The same `Node` + `MeshLink` abstractions extend to a
  full mesh; the watchdog already aggregates an arbitrary stream of messages.

---

## Team

**Signal in the Dark** — GreenHack 2026.
Barbora Fučíková · Vojtěch Jedlička · Michal Pech · Jaroslav Knápek
